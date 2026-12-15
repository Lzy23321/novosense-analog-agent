import React, {useEffect, useMemo, useState, useRef } from 'react'
import {
  ArrowLeft, Award, Copy, Download, Edit3, PanelLeftClose, PanelLeftOpen, RefreshCw, RotateCcw, Search, Sparkles, Square, Trash2, X,
} from 'lucide-react'
import { api, fmtCny, fmtCost, fmtDate, fmtPct, fmtRelativeTime, fmtSec, fmtSpeed, fmtTokens, shortModel, statusInfo, variantLabel } from '../api'
import type { AnalysisScope, HeatmapCell, LaunchPrefill, ModelOption, RunAnalytics, RunDetailResponse, RunSummaryItem, TrialInsights, TrialRow } from '../types'
import { AiChatDrawer } from '../components/AiChatDrawer'
import { CaseHeatmapMatrix, ParetoScatterChart, TokenBreakdownBar } from '../components/Charts'
import { LeaderboardTable } from '../components/LeaderboardTable'
import { CaptureToolbar } from '../components/CaptureToolbar'
import { DualCost } from '../components/DualCost'
import { TrialGroupsView } from '../components/TrialGroupsView'
import { TraceInsightsPanel } from '../components/TraceInsightsPanel'
import { LiveProgressCard } from '../components/LiveProgressCard'

export function RunsPage({
  runs,
  models,
  initialRunId,
  onReloadRuns,
  onPublished,
  onCloneToLaunch,
  notify,
}: {
  runs: RunSummaryItem[]
  models: ModelOption[]
  initialRunId?: string | null
  onReloadRuns: () => Promise<void>
  onPublished: (releaseId: string) => Promise<void>
  onCloneToLaunch: (prefill: LaunchPrefill) => void
  notify: (msg: string, isError?: boolean) => void
}) {
  const [selectedRunId, setSelectedRunId] = useState<string | null>(initialRunId ?? runs[0]?.runId ?? null)
  const [listFilter, setListFilter] = useState('')
  const [hideDryRun, setHideDryRun] = useState(false)

  const [detail, setDetail] = useState<RunDetailResponse | null>(null)
  const [analytics, setAnalytics] = useState<RunAnalytics | null>(null)
  const [loading, setLoading] = useState(false)

  const [selectedTrialId, setSelectedTrialId] = useState<string | null>(null)
  const [trialData, setTrialData] = useState<{ trial: TrialRow; insights: TrialInsights } | null>(null)
  const [loadingTrial, setLoadingTrial] = useState(false)

  const [chatOpen, setChatOpen] = useState(false)
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [analysisScope, setAnalysisScope] = useState<AnalysisScope>({ kind: 'run' })
  const [paretoAxis, setParetoAxis] = useState<'cost' | 'tokens' | 'time'>('cost')
  const [regrading, setRegrading] = useState(false)

  // Inline rename state
  const [editingName, setEditingName] = useState(false)
  const [nameInput, setNameInput] = useState('')
  const [deleteTarget, setDeleteTarget] = useState<{ runId: string; title: string } | null>(null)
  const [deleting, setDeleting] = useState(false)

  // Publish modal state
  const [publishOpen, setPublishOpen] = useState(false)
  const [pubTitle, setPubTitle] = useState('')
  const [pubSubtitle, setPubSubtitle] = useState('')
  const [pubNotes, setPubNotes] = useState('')
  const [pubTags, setPubTags] = useState('')
  const [pubPinned, setPubPinned] = useState(true)
  const [pubAiSummary, setPubAiSummary] = useState('')
  const [publishing, setPublishing] = useState(false)
  const reportRef = useRef<HTMLDivElement | null>(null)
  const paretoRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (initialRunId) setSelectedRunId(initialRunId)
  }, [initialRunId])

  useEffect(() => {
    if (!selectedRunId && runs.length) {
      const firstReal = runs.find(r => !r.dryRun) ?? runs[0]
      setSelectedRunId(firstReal.runId)
    }
  }, [runs, selectedRunId])

  const loadSelectedRun = async (runId: string) => {
    setLoading(true)
    try {
      const [det, ana] = await Promise.all([api.runDetail(runId), api.runAnalytics(runId)])
      setDetail(det)
      setAnalytics(ana)
      setNameInput(det.run.displayName ?? ana.displayName ?? runId)
      if (!pubAiSummary && det.audits[0]?.markdown) setPubAiSummary(det.audits[0].markdown)
    } catch (err: any) {
      notify(err.message, true)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    if (!selectedRunId) {
      setDetail(null)
      setAnalytics(null)
      return
    }
    setSelectedTrialId(null)
    setTrialData(null)
    setEditingName(false)
    loadSelectedRun(selectedRunId)
  }, [selectedRunId])

  useEffect(() => {
    if (!sidebarOpen) return
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setSidebarOpen(false) }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [sidebarOpen])

  useEffect(() => {
    setAnalysisScope({ kind: 'run' })
  }, [selectedRunId])

  useEffect(() => {
    if (!selectedRunId || detail?.run.status?.toLowerCase() !== 'running') return
    let inFlight = false
    let cancelled = false
    const timer = setInterval(async () => {
      if (inFlight || cancelled) return
      inFlight = true
      try {
        await onReloadRuns()
        const [det, ana] = await Promise.all([api.runDetailLite(selectedRunId), api.runAnalytics(selectedRunId)])
        if (!cancelled) {
          setDetail(det)
          setAnalytics(ana)
        }
      } catch (err) {
        console.warn('[RunsPage] transient live poll error:', err)
      } finally {
        inFlight = false
      }
    }, 1500)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [selectedRunId, detail?.run.status])

  const filteredRuns = useMemo(() => {
    const q = listFilter.trim().toLowerCase()
    return runs.filter(r => {
      if (hideDryRun && r.dryRun) return false
      if (!q) return true
      return `${r.displayName ?? ''} ${r.modelsSummary ?? ''} ${r.casesSummary ?? ''} ${r.runId} ${r.mode}`.toLowerCase().includes(q)
    })
  }, [runs, listFilter, hideDryRun])

  const openTrial = async (trialId: string) => {
    if (!selectedRunId) return
    setSelectedTrialId(trialId)
    setLoadingTrial(true)
    try {
      const res = await api.trialDetail(selectedRunId, trialId)
      setTrialData({ trial: res.trial, insights: res.insights })
    } catch (err: any) {
      notify(err.message, true)
    } finally {
      setLoadingTrial(false)
    }
  }

  const handleRename = async () => {
    if (!selectedRunId) return
    try {
      const res = await api.renameRun(selectedRunId, nameInput.trim())
      setEditingName(false)
      notify(res.customName ? `已重命名为「${res.displayName}」` : '已恢复自动语义标题')
      await Promise.all([onReloadRuns(), loadSelectedRun(selectedRunId)])
    } catch (err: any) {
      notify(err.message, true)
    }
  }

  const handleRegrade = async () => {
    if (!selectedRunId) return
    setRegrading(true)
    try {
      const res = await api.regradeRun(selectedRunId)
      notify(`离线重算完成（${res.gradeId}），0 Token 成本`)
      await Promise.all([onReloadRuns(), loadSelectedRun(selectedRunId)])
    } catch (err: any) {
      notify(err.message, true)
    } finally {
      setRegrading(false)
    }
  }

  const handleCancel = async () => {
    if (!selectedRunId) return
    try {
      await api.cancelRun(selectedRunId)
      notify('已发送停止信号')
      await Promise.all([onReloadRuns(), loadSelectedRun(selectedRunId)])
    } catch (err: any) {
      notify(err.message, true)
    }
  }

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return
    setDeleting(true)
    try {
      const targetId = deleteTarget.runId
      await api.deleteRun(targetId)
      setDeleteTarget(null)
      notify('已删除测评记录')
      const remaining = runs.filter(r => r.runId !== targetId)
      if (selectedRunId === targetId) {
        setSelectedRunId(remaining[0]?.runId ?? null)
      }
      await onReloadRuns()
    } catch (err: any) {
      notify(err.message, true)
    } finally {
      setDeleting(false)
    }
  }

  const cloneRun = (onlyFailed: boolean) => {
    if (!detail) return
    const allCaseIds = detail.run.caseIds ?? [...new Set(detail.run.results.map(r => r.caseId))]
    const failedCaseIds = [...new Set(detail.run.results.filter(r => !(r.passed === true || r.status === 'PASSED' || r.status === 'PASS')).map(r => r.caseId))]
    const targetCases = onlyFailed ? failedCaseIds : allCaseIds
    if (!targetCases.length) {
      notify('当前批次没有失败题目需要重跑')
      return
    }
    const modelList = [...new Set(detail.run.results.map(r => r.model ?? r.modelKey).filter(Boolean) as string[])].map(modelKey => ({
      modelKey,
      tier: (/flash|mini|lite|haiku/i.test(modelKey) ? 'lightweight' : 'frontier') as 'frontier' | 'lightweight',
    }))
    onCloneToLaunch({
      bankId: detail.run.bankId ?? 'default',
      mode: detail.run.mode,
      caseIds: targetCases,
      models: modelList.length ? modelList : undefined,
      repeats: detail.run.repeats ?? 1,
      pdk: detail.run.pdkProfile ?? 'smic18mmrf',
      customConfig: detail.run.customConfig ?? null,
      sourceLabel: `${onlyFailed ? '仅重跑失败题' : '克隆配置'} ← ${analytics?.displayName ?? detail.run.displayName ?? detail.run.runId}`,
    })
  }

  const openPublishModal = () => {
    if (!detail) return
    setPubTitle(detail.run.displayName ?? detail.run.runId)
    setPubSubtitle(`${detail.run.modelsSummary ?? ''} · ${detail.run.casesSummary ?? ''}`)
    setPubNotes('')
    setPubTags(detail.run.mode)
    setPubPinned(true)
    if (!pubAiSummary && detail.audits[0]?.markdown) setPubAiSummary(detail.audits[0].markdown)
    setPublishOpen(true)
  }

  const handlePublish = async () => {
    if (!selectedRunId || !pubTitle.trim()) return
    setPublishing(true)
    try {
      const snap = await api.publishRelease({
        runId: selectedRunId,
        title: pubTitle.trim(),
        subtitle: pubSubtitle.trim(),
        notes: pubNotes.trim(),
        tags: pubTags.split(/[,，\s]+/).filter(Boolean),
        pinned: pubPinned,
        aiSummary: pubAiSummary.trim(),
      })
      setPublishOpen(false)
      notify(`已发布固定快照「${snap.title}」到 Git 仓库`)
      await onPublished(snap.releaseId)
    } catch (err: any) {
      notify(err.message, true)
    } finally {
      setPublishing(false)
    }
  }

  const caseTitleMap = useMemo(() => {
    const map = new Map<string, string>()
    for (const c of analytics?.caseBreakdown ?? []) map.set(c.caseId, c.title || c.caseId)
    return map
  }, [analytics])
  const topTokenCases = useMemo(() => [...(analytics?.caseBreakdown ?? [])].sort((a, b) => b.avgTokens - a.avgTokens).slice(0, 6), [analytics])
  const maxCaseTokens = Math.max(1, ...topTokenCases.map(c => c.avgTokens))
  const tableMax = useMemo(() => {
    const rows = detail?.run.results ?? []
    let maxTok = 1, maxWall = 1, maxTurns = 1
    for (const r of rows) {
      maxTok = Math.max(maxTok, r.tokens?.total ?? 0)
      maxWall = Math.max(maxWall, r.wallSec ?? (r.durationMs ? r.durationMs / 1000 : 0))
      maxTurns = Math.max(maxTurns, (r.steps ?? 0) + (r.tools ?? r.toolCalls?.length ?? 0))
    }
    return { maxTok, maxWall, maxTurns }
  }, [detail])
  const isRunning = detail?.run.status?.toLowerCase() === 'running'
  const currentTitle = detail?.run.displayName ?? analytics?.displayName ?? selectedRunId ?? ''
  const resultKeyOf = (row: TrialRow) => `${row.caseId}:${row.model ?? row.modelKey}:${row.variant ?? 'with_skill'}:${row.repeat ?? row.repeatIndex ?? 1}`

  const openScopedAi = (nextScope: AnalysisScope) => {
    setAnalysisScope(nextScope)
    setChatOpen(true)
  }

  const scopeLabelText = useMemo(() => {
    switch (analysisScope.kind) {
      case 'run': return currentTitle || '整体批次'
      case 'case': return `题目：${caseTitleMap.get(analysisScope.caseId) ?? analysisScope.caseId}`
      case 'model': return `模型：${shortModel(analysisScope.model)}${analysisScope.variant ? ` (${variantLabel(analysisScope.variant)})` : ''}`
      case 'group': return `分组：${caseTitleMap.get(analysisScope.caseId) ?? analysisScope.caseId} × ${shortModel(analysisScope.model)} (${variantLabel(analysisScope.variant)})`
      case 'trial': return `单次试跑：${analysisScope.trialId}`
    }
  }, [analysisScope, caseTitleMap, currentTitle])

  return (
    <div className="runs-workspace sidebar-collapsed">
      {/* Left Overlay History Drawer (default closed; never squishes main 9-col table!) */}
      {sidebarOpen && (
      <div className="history-drawer-backdrop" onClick={() => setSidebarOpen(false)}>
      <div className="runs-sidebar history-drawer-panel" onClick={e => e.stopPropagation()}>
        <div className="row-between">
          <strong style={{ fontSize: 13, color: 'var(--text-secondary)' }}>历史测评 ({filteredRuns.length})</strong>
          <div className="row" style={{ gap: 5 }}>
            <button type="button" className={`chip-btn ${hideDryRun ? 'active' : ''}`} style={{ padding: '2px 7px', fontSize: 11 }} onClick={() => setHideDryRun(v => !v)}>
              隐藏预演
            </button>
            <button type="button" className="btn btn-xs btn-ghost" title="刷新列表" onClick={() => onReloadRuns()}>
              <RefreshCw size={12} />
            </button>
            <button type="button" className="btn btn-xs btn-ghost" title="收起历史列表以加宽右侧视图" onClick={() => setSidebarOpen(false)}>
              <PanelLeftClose size={13} />
            </button>
          </div>
        </div>

        <div style={{ position: 'relative' }}>
          <Search size={13} style={{ position: 'absolute', left: 9, top: 9, color: 'var(--text-quaternary)' }} />
          <input
            className="input"
            style={{ paddingLeft: 28, paddingTop: 5, paddingBottom: 5, fontSize: 12 }}
            placeholder="搜模型、题号或名称…"
            value={listFilter}
            onChange={e => setListFilter(e.target.value)}
          />
        </div>

        {filteredRuns.length === 0 ? (
          <div className="card empty-state" style={{ padding: 24 }}>暂无匹配测评记录</div>
        ) : (
          <div className="sidebar-list">
            {filteredRuns.map(r => {
              const st = statusInfo(r.status)
              const active = selectedRunId === r.runId
              const dotTone = r.dryRun ? 'muted' : r.status === 'running' ? 'warn' : (r.passRate ?? 0) >= 0.8 ? 'pass' : (r.passRate ?? 0) > 0 ? 'warn' : 'fail'
              return (
                <button
                  key={r.runId}
                  type="button"
                  className={`run-card ${active ? 'active' : ''}`}
                  onClick={() => { setSelectedRunId(r.runId); setSidebarOpen(false) }}
                  title={`批次 ID: ${r.runId}\n题目: ${r.casesSummary ?? ''}\n开始于: ${fmtDate(r.startedAt)}`}
                >
                  {/* Row 1: Status dot + Human-readable Title + Delete */}
                  <div style={{ display: 'flex', alignItems: 'flex-start', gap: 7 }}>
                    <span className={`status-dot ${dotTone}`} style={{ marginTop: 5 }} />
                    <div className="run-card-title" style={{ flex: 1 }}>
                      {r.displayName || `${r.mode} · ${r.caseCount ?? 0}题`}
                    </div>
                    {r.status !== 'running' && (
                      <span
                        role="button"
                        tabIndex={0}
                        className="run-card-del"
                        title="删除这条历史测评"
                        aria-label="删除这条历史测评"
                        onClick={e => {
                          e.stopPropagation()
                          setDeleteTarget({ runId: r.runId, title: r.displayName || r.runId })
                        }}
                        onKeyDown={e => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault()
                            e.stopPropagation()
                            setDeleteTarget({ runId: r.runId, title: r.displayName || r.runId })
                          }
                        }}
                      >
                        <Trash2 size={12} />
                      </span>
                    )}
                  </div>

                  {/* Row 2: Pass rate or live progress + token */}
                  {r.status === 'running' ? (
                    <div style={{ marginTop: 7 }}>
                      <div className="row-between" style={{ fontSize: 11.5 }}>
                        <span className="num" style={{ color: 'var(--accent)', fontWeight: 600 }}>
                          进行中 {r.live?.completed ?? r.total ?? 0}/{r.live?.total ?? r.plannedTotal ?? '?'}
                        </span>
                        <span className="num" style={{ color: 'var(--text-secondary)' }}>
                          {fmtTokens(r.live?.totalLiveTokens ?? r.totalTokens)}
                        </span>
                      </div>
                      <div className="mini-bar-track" style={{ marginTop: 5 }}>
                        <div
                          className="mini-bar-fill"
                          style={{
                            width: `${Math.min(100, Math.max(8, ((r.live?.completed ?? r.total ?? 0) / Math.max(r.live?.total ?? r.plannedTotal ?? 1, 1)) * 100)).toFixed(1)}%`,
                            background: 'var(--accent)',
                          }}
                        />
                      </div>
                    </div>
                  ) : (
                    <div className="row-between" style={{ marginTop: 7, fontSize: 12 }}>
                      <div className="row" style={{ gap: 6 }}>
                        <strong className="num" style={{ color: r.dryRun ? 'var(--text-tertiary)' : 'var(--accent)', fontSize: 13 }}>
                          {r.dryRun ? '预演' : fmtPct(r.passRate)}
                        </strong>
                        {r.earlyStops > 0 && <span className="badge badge-warn" style={{ padding: '0 5px', fontSize: 10.5 }}>{r.earlyStops}早停</span>}
                      </div>
                      <span className="num" style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                        {r.avgTokPerSec ? fmtSpeed(r.avgTokPerSec) : fmtTokens(r.totalTokens)}
                      </span>
                    </div>
                  )}

                  {/* Row 3: Cases summary & relative time */}
                  <div className="row-between" style={{ marginTop: 6, fontSize: 11, color: 'var(--text-tertiary)' }}>
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 165 }}>
                      {r.casesSummary || st.label}
                    </span>
                    <span style={{ flexShrink: 0 }}>{fmtRelativeTime(r.startedAt)}</span>
                  </div>
                </button>
              )
            })}
          </div>
        )}
      </div>
      </div>
      )}

      {/* Center Main Area */}
      <div className="runs-main" ref={reportRef}>
        {!selectedRunId ? (
          <div className="card empty-state">
            <div style={{ marginBottom: 10 }}>暂无选中的测评批次</div>
            <button type="button" className="btn btn-sm btn-primary" onClick={() => setSidebarOpen(true)}>
              <PanelLeftOpen size={13} /> 打开历史测评 ({filteredRuns.length})
            </button>
          </div>
        ) : loading && !detail ? (
          <div className="card empty-state">
            <div style={{ marginBottom: 10 }}>正在加载测评分析…</div>
            <button type="button" className="btn btn-xs" onClick={() => setSidebarOpen(true)}>
              <PanelLeftOpen size={13} /> 切换历史测评 ({filteredRuns.length})
            </button>
          </div>
        ) : detail && analytics ? (
          <>
            {/* Human-Readable Header Toolbar */}
            <div className="card card-compact run-header-card">
              <div className="run-header-top">
                <div className="run-header-title-group">
                  {!sidebarOpen && (
                    <button type="button" className="btn btn-xs" title="展开左侧历史测评列表" onClick={() => setSidebarOpen(true)}>
                      <PanelLeftOpen size={13} /> 历史 ({filteredRuns.length})
                    </button>
                  )}
                  {editingName ? (
                    <div className="row" style={{ gap: 6, flex: 1 }}>
                      <input
                        className="input"
                        style={{ maxWidth: 420, fontWeight: 600 }}
                        value={nameInput}
                        autoFocus
                        onChange={e => setNameInput(e.target.value)}
                        onKeyDown={e => { if (e.key === 'Enter') handleRename(); if (e.key === 'Escape') setEditingName(false) }}
                      />
                      <button type="button" className="btn btn-sm btn-primary" onClick={handleRename}>保存名称</button>
                      <button type="button" className="btn btn-sm btn-ghost" onClick={() => setEditingName(false)}>取消</button>
                    </div>
                  ) : (
                    <>
                      <h2 className="run-header-title">{currentTitle}</h2>
                      <span className={`badge badge-${statusInfo(detail.run.status).tone}`}>{statusInfo(detail.run.status).label}</span>
                      <button type="button" className="btn btn-xs btn-ghost" title="自定义批次名称" onClick={() => { setNameInput(currentTitle); setEditingName(true) }}>
                        <Edit3 size={12} /> 重命名
                      </button>
                    </>
                  )}
                </div>

                <div className="run-header-actions" data-capture-ignore="true">
                  <CaptureToolbar
                    targetRef={reportRef}
                    title={currentTitle}
                    subtitle={`${detail.run.modeLabel ?? detail.run.mode} · ${detail.run.modelsSummary ?? ''}`}
                    fileBaseName={`eval-${selectedRunId}`}
                    notify={notify}
                  />
                  {isRunning && (
                    <button type="button" className="btn btn-sm btn-danger" onClick={handleCancel}>
                      <Square size={12} /> 停止
                    </button>
                  )}
                  <button type="button" className="btn btn-sm btn-primary" disabled={isRunning} onClick={openPublishModal}>
                    <Award size={13} /> 发布固定
                  </button>
                  <button type="button" className="btn btn-sm" onClick={() => cloneRun(false)} title="克隆这套配置去发起页重跑">
                    <Copy size={13} /> 克隆
                  </button>
                  {analytics.overview.failed + analytics.overview.earlyStopped > 0 && (
                    <button type="button" className="btn btn-sm" onClick={() => cloneRun(true)}>
                      <RotateCcw size={13} /> 仅重跑失败题
                    </button>
                  )}
                  {detail.canRegrade && (
                    <button type="button" className="btn btn-sm" disabled={regrading || isRunning} onClick={handleRegrade}>
                      <RefreshCw size={12} /> {regrading ? '重算中' : '重算'}
                    </button>
                  )}
                  <a className="btn btn-sm" href={`/api/runs/${encodeURIComponent(selectedRunId)}/export`} download={`${selectedRunId}.md`} style={{ textDecoration: 'none' }}>
                    <Download size={12} /> MD
                  </a>
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    disabled={isRunning}
                    title={isRunning ? '请先停止后再删除' : '删除当前测评记录'}
                    style={{ color: 'var(--fail-text)' }}
                    onClick={() => setDeleteTarget({ runId: selectedRunId, title: currentTitle })}
                  >
                    <Trash2 size={12} /> 删除
                  </button>
                  <button type="button" className={`btn btn-sm ${chatOpen ? 'btn-purple' : ''}`} onClick={() => { if (!chatOpen && selectedTrialId) setAnalysisScope({ kind: 'trial', trialId: selectedTrialId }); setChatOpen(v => !v) }}>
                    <Sparkles size={13} /> {chatOpen ? '收起 AI' : 'AI 助手'}
                  </button>
                </div>
              </div>

              <div className="run-header-meta">
                <span className="badge badge-accent">{detail.run.modeLabel ?? detail.run.mode}</span>
                {detail.run.customConfig && (
                  <span className="badge badge-purple">
                    自定义：{detail.run.customConfig.skills ? `${detail.run.customConfig.skills.length}技能` : '默认技能'} · {detail.run.customConfig.tools ? `${detail.run.customConfig.tools.length}工具` : '全部工具'}{detail.run.customConfig.fixture && detail.run.customConfig.fixture !== 'default' ? ` · ${detail.run.customConfig.fixture}` : ''}
                  </span>
                )}
                <span className="run-meta-item">模型：<strong>{detail.run.modelsSummary ?? '—'}</strong></span>
                <span className="run-meta-item">范围：<strong>{detail.run.casesSummary ?? '—'}</strong></span>
                <span className="run-meta-item">时间：{fmtDate(detail.run.startedAt)}</span>
                <span className="mono run-meta-id" title="底层批次 ID">#{detail.run.runId.slice(-8)}</span>
              </div>
            </div>

            {isRunning && (
              <LiveProgressCard
                startedAt={detail.run.startedAt}
                live={detail.live}
                results={detail.run.results}
                logTail={detail.logTail}
                onOpenTrial={openTrial}
                onAnalyzeScope={openScopedAi}
              />
            )}

            {/* Failure & Timeout Root-Cause Breakdown Banner */}
            {!selectedTrialId && (analytics.diagnosisBreakdown?.length ?? 0) > 0 && (
              <div className="card card-compact" style={{ background: '#fffcf7', borderColor: 'var(--warn-border)' }}>
                <div className="row-between">
                  <div style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--warn-text)' }}>
                    异常原因汇总
                  </div>
                  <div className="row" style={{ gap: 6 }}>
                    {analytics.diagnosisBreakdown!.map(d => (
                      <span key={d.code} className={`badge badge-${d.tone}`}>
                        {d.label} ×{d.count}
                      </span>
                    ))}
                  </div>
                </div>
              </div>
            )}

            {selectedTrialId ? (
              <div className="stack">
                <div className="row-between">
                  <button type="button" className="btn btn-sm" onClick={() => { setSelectedTrialId(null); setTrialData(null) }}>
                    <ArrowLeft size={14} /> 返回批次总览
                  </button>

                </div>
                {loadingTrial || !trialData ? (
                  <div className="card empty-state">正在聚合轨迹洞察…</div>
                ) : (
                  <TraceInsightsPanel
                    trial={trialData.trial}
                    insights={trialData.insights}
                    feedback={detail.feedback[resultKeyOf(trialData.trial)]}
                    onSaveFeedback={async (verdict, note) => {
                      await api.saveFeedback(selectedRunId, { resultKey: resultKeyOf(trialData.trial), verdict, note })
                      notify('已保存人工复核备注')
                      await loadSelectedRun(selectedRunId)
                    }}
                    onAskAi={() => { if (selectedTrialId) openScopedAi({ kind: 'trial', trialId: selectedTrialId }); else setChatOpen(true) }}
                  />
                )}
              </div>
            ) : (
              <>
                {/* 4 Clean KPI Cards (with Output Token Speed!) */}
                <div className="kpi-grid">
                  <div className="kpi-card">
                    <div className="kpi-label">通过率</div>
                    <div className="kpi-value" style={{ color: 'var(--accent)' }}>{fmtPct(analytics.overview.passRate)}</div>
                    <div className="kpi-foot">{analytics.overview.passed} 通过 · {analytics.overview.failed} 失败 · {analytics.overview.earlyStopped} 早停</div>
                  </div>
                  <div className="kpi-card">
                    <div className="kpi-label">输出速度 (Speed)</div>
                    <div className="kpi-value">
                      {analytics.overview.avgTokPerSec !== null && analytics.overview.avgTokPerSec !== undefined
                        ? <>{analytics.overview.avgTokPerSec.toFixed(1)}<span className="kpi-unit">tok/s</span></>
                        : '—'}
                    </div>
                    <div className="kpi-foot">平均耗时 {fmtSec(analytics.overview.avgWallSec)} · 均 {analytics.overview.avgSteps.toFixed(1)} 轮对话</div>
                  </div>
                  <div className="kpi-card">
                    <div className="kpi-label">总 Token 消耗</div>
                    <div className="kpi-value">{fmtTokens(analytics.overview.totalTokens.total)}</div>
                    <div className="kpi-foot">缓存命中率 {fmtPct(analytics.overview.totalTokens.cacheHitRate)}</div>
                  </div>
                  <div className="kpi-card">
                    <div className="kpi-label">预估总费用 & 工具</div>
                    <div className="kpi-value" style={{ fontSize: 18 }}>
                      <DualCost
                        usd={analytics.overview.totalCostUsd}
                        cny={analytics.overview.totalCostCny}
                        usdToCny={analytics.efficiencyBaseline?.usdToCny}
                      />
                    </div>
                    <div className="kpi-foot">
                      单次均 {analytics.overview.avgCostUsd !== null && analytics.overview.avgCostUsd !== undefined ? fmtCost(analytics.overview.avgCostUsd) : '—'} · 工具 {analytics.overview.totalTools} 次
                    </div>
                  </div>
                </div>

                {/* Token Breakdown + Top Token Cases */}
                <div className="grid-2">
                  <div className="card">
                    <div className="card-header" style={{ marginBottom: 10 }}>
                      <h3 className="card-title">Token 消耗结构</h3>
                    </div>
                    <TokenBreakdownBar tokens={analytics.overview.totalTokens} />
                  </div>

                  <div className="card">
                    <div className="card-header" style={{ marginBottom: 10 }}>
                      <h3 className="card-title">单题消耗与完成情况</h3>
                    </div>
                    <div className="stack-sm" style={{ gap: 12 }}>
                      {topTokenCases.map(c => {
                        const rateTone = c.passRate === 1 ? 'pass' : c.passRate === 0 ? 'fail' : 'warn'
                        return (
                          <div key={c.caseId} style={{ minWidth: 0 }}>
                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 4 }}>
                              <span
                                style={{
                                  fontSize: 13, fontWeight: 600, color: 'var(--text-primary)',
                                  overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0, flex: 1,
                                }}
                                title={`${c.title || c.caseId} (${c.caseId})`}
                              >
                                {c.title || c.caseId}
                              </span>
                              <span className={`badge badge-${rateTone}`} style={{ flexShrink: 0, fontSize: 11 }}>
                                通过率 {fmtPct(c.passRate, 0)}
                              </span>
                            </div>
                            <div className="row-between" style={{ fontSize: 11.5, color: 'var(--text-tertiary)', marginBottom: 5, gap: 6 }}>
                              <span className="num">
                                Token <strong style={{ color: 'var(--text-primary)' }}>{fmtTokens(c.avgTokens)}</strong>
                              </span>
                              <span className="num">
                                耗时 <strong style={{ color: 'var(--text-secondary)', fontWeight: 500 }}>{fmtSec(c.avgWallSec)}</strong>
                                {c.maxWallSec ? <span style={{ color: 'var(--text-quaternary)' }}> / 限 {c.maxWallSec}s</span> : null}
                              </span>
                            </div>
                            <div className="bar-track">
                              <div className="bar-fill" style={{ width: `${(c.avgTokens / maxCaseTokens * 100).toFixed(1)}%`, background: c.passRate === 1 ? '#2563eb' : c.passRate === 0 ? '#f43f5e' : '#f59e0b' }} />
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  </div>
                </div>

                {/* Case x Model Heatmap Matrix BEFORE Efficiency Scatter */}
                <div className="card">
                  <div className="card-header" style={{ marginBottom: 10 }}>
                    <h3 className="card-title">题目 × 模型 结果矩阵</h3>
                  </div>
                  <CaseHeatmapMatrix
                    models={analytics.heatmap.models}
                    cases={analytics.heatmap.cases}
                    cells={analytics.heatmap.cells}
                    onSelectCell={(cell: HeatmapCell) => { if (cell.trialId) openTrial(cell.trialId) }}
                    onAnalyzeGroup={(caseId, model, variant) => openScopedAi({ kind: 'group', caseId, model, variant })}
                  />
                </div>

                {analytics.leaderboard.length > 0 && (
                  <LeaderboardTable
                    rows={analytics.leaderboard}
                    baseline={analytics.efficiencyBaseline}
                    onAnalyzeModel={row => openScopedAi({ kind: 'model', model: row.model, variant: row.variant })}
                    notify={notify}
                  />
                )}

                {analytics.pareto.length > 1 && (
                  <div className="card" ref={paretoRef}>
                    <div className="card-header" style={{ marginBottom: 10 }}>
                      <h3 className="card-title">效率对比（Artificial Analysis 帕累托视图）</h3>
                      <CaptureToolbar targetRef={paretoRef} title={`${currentTitle} · 帕累托效率对比`} fileBaseName={`pareto-${selectedRunId}`} compact notify={notify} />
                    </div>
                    <ParetoScatterChart points={analytics.pareto} xAxis={paretoAxis} onAxisChange={setParetoAxis} />
                  </div>
                )}

                {/* Grouped Trials View with Repeats Convergence & Scoped AI */}
                <TrialGroupsView
                  rows={detail.run.results}
                  caseTitleMap={caseTitleMap}
                  diagnostics={analytics.trialDiagnostics}
                  usdToCny={analytics.efficiencyBaseline?.usdToCny ?? 7.2}
                  onOpenTrial={openTrial}
                  onAnalyzeScope={openScopedAi}
                  title="任务明细"
                />
              </>
            )}
          </>
        ) : null}
      </div>

      {/* Right Column: Resizable Streaming AI Chat Drawer */}
      {chatOpen && selectedRunId && (
        <AiChatDrawer
          runId={selectedRunId}
          runTitle={currentTitle}
          analysisScope={analysisScope}
          scopeLabel={scopeLabelText}
          onChangeScope={setAnalysisScope}
          focusedTrialId={selectedTrialId}
          models={models}
          onClose={() => setChatOpen(false)}
          onUseAsSummary={(markdown) => {
            setPubAiSummary(markdown)
            openPublishModal()
          }}
          notify={notify}
        />
      )}

      {/* Delete Run Confirmation Modal */}
      {deleteTarget && (
        <div className="modal-backdrop" onClick={() => !deleting && setDeleteTarget(null)}>
          <div className="modal-dialog" style={{ maxWidth: 440 }} onClick={e => e.stopPropagation()}>
            <div className="modal-header">
              <h3 style={{ margin: 0, fontSize: 15 }}>确认删除测评记录</h3>
              <button type="button" className="btn btn-xs btn-ghost" disabled={deleting} onClick={() => setDeleteTarget(null)}>
                <X size={14} />
              </button>
            </div>
            <div className="modal-body">
              <p style={{ margin: 0, fontSize: 13, color: 'var(--text-secondary)', lineHeight: 1.6 }}>
                确定永久删除 <strong style={{ color: 'var(--text-primary)' }}>{deleteTarget.title}</strong>（<span className="mono">#{deleteTarget.runId.slice(-8)}</span>）吗？
                该操作会清理对应的轨迹与结果文件且不可恢复，但不会影响已发布到榜单的固定快照。
              </p>
            </div>
            <div className="modal-footer">
              <button type="button" className="btn btn-sm" disabled={deleting} onClick={() => setDeleteTarget(null)}>取消</button>
              <button type="button" className="btn btn-sm btn-danger" disabled={deleting} onClick={handleConfirmDelete}>
                <Trash2 size={12} /> {deleting ? '删除中…' : '确认删除'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Publish Release Modal */}
      {publishOpen && (
        <div className="modal-backdrop" onClick={() => setPublishOpen(false)}>
          <div className="modal-dialog" onClick={e => e.stopPropagation()}>
            <div className="modal-header">
              <div>
                <h3 style={{ margin: 0, fontSize: 16 }}>发布并固定本次测评结果</h3>
                <div style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>快照将写入 Git 仓库 <code className="inline-code">docs/evals/published/</code>，永久固定展示</div>
              </div>
              <button type="button" className="btn btn-xs btn-ghost" onClick={() => setPublishOpen(false)}><X size={16} /></button>
            </div>
            <div className="modal-body stack-sm">
              <div className="field">
                <label className="field-label">发布标题 *</label>
                <input className="input" value={pubTitle} onChange={e => setPubTitle(e.target.value)} />
              </div>
              <div className="field">
                <label className="field-label">副标题</label>
                <input className="input" value={pubSubtitle} onChange={e => setPubSubtitle(e.target.value)} />
              </div>
              <div className="grid-2">
                <div className="field">
                  <label className="field-label">标签（逗号分隔）</label>
                  <input className="input" value={pubTags} onChange={e => setPubTags(e.target.value)} placeholder="baseline, smic18" />
                </div>
                <div className="field" style={{ justifyContent: 'flex-end' }}>
                  <label className="row" style={{ cursor: 'pointer', fontSize: 13 }}>
                    <input type="checkbox" checked={pubPinned} onChange={e => setPubPinned(e.target.checked)} />
                    置顶展示在「发布榜单」首位
                  </label>
                </div>
              </div>
              <div className="field">
                <label className="field-label">发布备注</label>
                <textarea className="textarea" value={pubNotes} onChange={e => setPubNotes(e.target.value)} placeholder="说明本次版本背景、已知限制或对比结论…" />
              </div>
              <div className="field">
                <label className="field-label">AI 评测总结纪要（可从右侧 AI 助手一键沉淀）</label>
                <textarea className="textarea" style={{ minHeight: 110 }} value={pubAiSummary} onChange={e => setPubAiSummary(e.target.value)} />
              </div>
            </div>
            <div className="modal-footer">
              <span style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>源批次：{currentTitle}</span>
              <div className="row" style={{ gap: 8 }}>
                <button type="button" className="btn" onClick={() => setPublishOpen(false)}>取消</button>
                <button type="button" className="btn btn-primary" disabled={publishing || !pubTitle.trim()} onClick={handlePublish}>
                  <Award size={14} /> {publishing ? '正在固化…' : '确认发布并固定'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
