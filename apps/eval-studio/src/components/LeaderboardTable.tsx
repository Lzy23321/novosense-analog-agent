import React, { useEffect, useMemo, useRef, useState } from 'react'
import { RotateCcw } from 'lucide-react'
import { fmtCny, fmtCost, fmtFom, fmtPct, fmtSec, fmtTokens, shortModel, variantLabel } from '../api'
import type { LeaderboardRow, RunAnalytics } from '../types'
import { DualCost } from './DualCost'
import { CaptureToolbar } from './CaptureToolbar'

type SortKey =
  | 'passRate'
  | 'avgWallSec'
  | 'avgSteps'
  | 'totalTokens'
  | 'cacheHitRate'
  | 'avgCostUsd'
  | 'costPerPassUsd'
  | 'agentFom'
  | 'effectiveCostPerPassCny'

const OPTIMAL_DIR: Record<SortKey, 'asc' | 'desc'> = {
  passRate: 'desc',
  avgWallSec: 'asc',
  avgSteps: 'asc',
  totalTokens: 'asc',
  cacheHitRate: 'desc',
  avgCostUsd: 'asc',
  costPerPassUsd: 'asc',
  agentFom: 'desc',
  effectiveCostPerPassCny: 'asc',
}

export function LeaderboardTable({
  rows,
  baseline,
  title = '模型综合排行（9 项核心指标）',
  onAnalyzeModel,
}: {
  rows: LeaderboardRow[]
  baseline?: RunAnalytics['efficiencyBaseline']
  title?: string
  onAnalyzeModel?: (row: LeaderboardRow) => void
  notify?: (msg: string, isError?: boolean) => void
}) {
  const cardRef = useRef<HTMLDivElement | null>(null)
  const defaultRate = baseline?.engineerWaitRateCnyPerMin ?? 1.5
  const usdToCny = baseline?.usdToCny ?? 7.2
  const [waitRate, setWaitRate] = useState<number>(defaultRate)
  const [waitText, setWaitText] = useState<string>(() => String(defaultRate))
  const [sortKey, setSortKey] = useState<SortKey | null>(null)
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc')

  useEffect(() => {
    setWaitRate(defaultRate)
    setWaitText(String(defaultRate))
  }, [defaultRate])

  const enriched = useMemo(() => {
    return rows.map((row, defaultOrder) => {
      const complete = row.pricingComplete ?? (row.totalCostUsd !== null && !row.costIncomplete)
      const totalCny = row.totalCostCny ?? (row.totalCostUsd !== null ? row.totalCostUsd * usdToCny : null)
      const totalWall = row.totalWallSec ?? (row.avgWallSec * row.total)
      const effCny = row.passed > 0 && complete && totalCny !== null
        ? (totalCny + (totalWall / 60) * waitRate) / row.passed
        : null
      const cacheHit = row.cacheHitRate !== undefined ? row.cacheHitRate : (row.tokenBreakdown?.cacheHitRate ?? null)
      return { row, defaultOrder, effCny, cacheHit, complete }
    })
  }, [rows, usdToCny, waitRate])

  const sorted = useMemo(() => {
    if (!sortKey) return enriched
    const valOf = (item: typeof enriched[number]): number | null => {
      const r = item.row
      switch (sortKey) {
        case 'passRate': return r.passRate
        case 'avgWallSec': return r.avgWallSec
        case 'avgSteps': return r.avgSteps
        case 'totalTokens': return r.totalTokens
        case 'cacheHitRate': return item.cacheHit
        case 'avgCostUsd': return item.complete ? r.avgCostUsd : null
        case 'costPerPassUsd': return item.complete ? (r.costPerPassUsd ?? null) : null
        case 'agentFom': return item.complete ? (r.agentFom ?? null) : null
        case 'effectiveCostPerPassCny': return item.effCny
      }
    }
    return [...enriched].sort((a, b) => {
      const av = valOf(a)
      const bv = valOf(b)
      const aOk = typeof av === 'number' && Number.isFinite(av)
      const bOk = typeof bv === 'number' && Number.isFinite(bv)
      if (!aOk && !bOk) return a.defaultOrder - b.defaultOrder || a.row.key.localeCompare(b.row.key)
      if (!aOk) return 1
      if (!bOk) return -1
      const diff = sortDir === 'asc' ? av! - bv! : bv! - av!
      if (Math.abs(diff) > 1e-12) return diff
      return a.defaultOrder - b.defaultOrder || a.row.key.localeCompare(b.row.key)
    })
  }, [enriched, sortKey, sortDir])

  if (!rows.length) return null

  const toggleSort = (key: SortKey) => {
    if (sortKey === key) {
      setSortDir(prev => prev === 'asc' ? 'desc' : 'asc')
    } else {
      setSortKey(key)
      setSortDir(OPTIMAL_DIR[key])
    }
  }

  const isReverseSort = sortKey !== null && sortDir !== OPTIMAL_DIR[sortKey]

  const renderTh = (key: SortKey, label: string, tip: string) => {
    const active = sortKey === key
    const arrow = active ? (sortDir === 'asc' ? ' ▲' : ' ▼') : ''
    const ariaSort = active ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none'
    return (
      <th className="text-right" aria-sort={ariaSort} title={tip}>
        <button
          type="button"
          onClick={() => toggleSort(key)}
          style={{
            background: 'none',
            border: 'none',
            padding: 0,
            cursor: 'pointer',
            font: 'inherit',
            fontWeight: active ? 700 : 600,
            color: active ? 'var(--accent)' : 'inherit',
            whiteSpace: 'nowrap',
          }}
        >
          {label}{arrow}
        </button>
      </th>
    )
  }

  return (
    <div className="card" ref={cardRef}>
      <div className="row-between" style={{ marginBottom: 12, flexWrap: 'wrap', gap: 10 }}>
        <div>
          <h3 className="card-title">{title}</h3>
          <p className="card-subtitle">
            {baseline?.refCostUsd && baseline?.refWallSec
              ? `点击任意指标列头切换升降序 · Agent FoM 基准：${fmtCost(baseline.refCostUsd)} (${fmtCny(baseline.refCostUsd * usdToCny)}) · ${fmtSec(baseline.refWallSec)}`
              : '点击任意指标列头切换升降序（默认按通过率、Agent FoM、平均 Token 综合排序）'}
          </p>
        </div>
        <div className="row" style={{ gap: 6, flexWrap: 'wrap', fontSize: 12 }}>
          {sortKey && (
            <button type="button" className="btn btn-xs" onClick={() => setSortKey(null)} title="恢复综合默认排行">
              <RotateCcw size={11} /> 恢复默认排序
            </button>
          )}
          <span style={{ color: 'var(--text-secondary)' }}>等待折算 (¥/分):</span>
          <input
            type="text"
            inputMode="decimal"
            className="input num"
            style={{ width: 64, padding: '3px 7px', fontSize: 13, fontWeight: 700, textAlign: 'right' }}
            value={waitText}
            onChange={e => {
              setWaitText(e.target.value)
              const n = Number(e.target.value)
              if (e.target.value.trim() !== '' && Number.isFinite(n) && n >= 0 && n <= 1000) {
                setWaitRate(n)
              }
            }}
            onBlur={() => setWaitText(String(waitRate))}
          />
          <span style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>
            (≈${(waitRate / usdToCny).toFixed(2)}/分)
          </span>
          {[
            { label: '¥0 纯API', val: 0 },
            { label: '¥1.5 标准', val: 1.5 },
            { label: '¥3.0 紧急', val: 3.0 },
          ].map(preset => (
            <button
              key={preset.val}
              type="button"
              className={`chip-btn ${Math.abs(waitRate - preset.val) < 0.01 ? 'active' : ''}`}
              style={{ padding: '2px 8px', fontSize: 11 }}
              onClick={() => { setWaitRate(preset.val); setWaitText(String(preset.val)) }}
            >
              {preset.label}
            </button>
          ))}
        </div>
      </div>

      <div className="table-wrap">
        <table className="data-table">
          <thead>
            <tr>
              <th style={{ width: 28 }}>#</th>
              <th style={{ minWidth: 165 }}>模型 / 变体</th>
              {renderTh('passRate', 'Pass Rate ↑', '正确率：通过次数 / 有效试跑次数')}
              {renderTh('avgWallSec', 'Avg Time ↓', '平均单次试跑端到端耗时')}
              {renderTh('avgSteps', 'Avg Steps ↓', '平均单次试跑轮次/步数')}
              {renderTh('totalTokens', 'Total Tokens ↓', '分组累计总 Token（含缓存）')}
              {renderTh('cacheHitRate', 'Cache Hit ↑', '缓存读占总输入比例（无输入样本记为 —）')}
              {renderTh('avgCostUsd', 'Cost / Task ↓', '单次试跑平均 API 费用（美元 / 人民币双币种）')}
              {renderTh('costPerPassUsd', 'Cost / Pass ↓', '摊入失败与早停后的单次成功 API 费用')}
              {renderTh('agentFom', 'Agent FoM ↑', '综合技术效率 = PassRate / sqrt((Cost/C_ref) * (Time/T_ref))')}
              {renderTh('effectiveCostPerPassCny', '综合成本/次 ↓', `单任务串行等效总成本（API费 + 等待折算 ¥${waitRate}/分）`)}
            </tr>
          </thead>
          <tbody>
            {sorted.map(({ row, effCny, cacheHit, complete }, idx) => {
              const fom = complete ? (row.agentFom ?? null) : null
              const fomTone = fom === null ? 'muted' : fom >= 1.2 ? 'pass' : fom >= 0.8 ? 'accent' : fom > 0 ? 'warn' : 'fail'
              const incompleteBadge = row.costIncomplete ? `已计价 ${row.costKnown ?? 0}/${row.total}` : null
              return (
                <tr key={row.key}>
                  <td className="num" style={{ fontWeight: 600, color: !isReverseSort && idx === 0 ? 'var(--accent)' : 'var(--text-tertiary)' }}>
                    {idx + 1}
                  </td>
                  <td>
                    <div className="row" style={{ gap: 6, flexWrap: 'nowrap' }}>
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontWeight: 600, color: 'var(--text-primary)', whiteSpace: 'nowrap' }} title={row.model}>
                          {shortModel(row.model)}
                        </div>
                        <div style={{ fontSize: 11, color: 'var(--text-tertiary)', whiteSpace: 'nowrap' }}>
                          {variantLabel(row.variant)} · {row.passed}/{row.total}
                        </div>
                      </div>
                      {onAnalyzeModel && (
                        <button
                          type="button"
                          className="btn btn-xs btn-ghost"
                          style={{ padding: '2px 6px', fontSize: 10.5 }}
                          title="让 AI 仅针对该模型/变体分组做深度分析"
                          onClick={() => onAnalyzeModel(row)}
                        >
                          AI
                        </button>
                      )}
                    </div>
                  </td>
                  <td className="text-right num">
                    <div style={{ fontWeight: 700, color: row.passRate === 1 ? 'var(--pass-text)' : row.passRate === 0 ? 'var(--fail-text)' : 'var(--text-primary)' }}>
                      {fmtPct(row.passRate)}
                    </div>
                    <div className="bar-track" style={{ width: 56, marginLeft: 'auto', marginTop: 3 }}>
                      <div className="bar-fill" style={{ width: `${(row.passRate * 100).toFixed(1)}%`, background: row.passRate === 1 ? '#10b981' : row.passRate === 0 ? '#f43f5e' : '#2563eb' }} />
                    </div>
                  </td>
                  <td className="text-right num">{fmtSec(row.avgWallSec)}</td>
                  <td className="text-right num">{row.avgSteps.toFixed(1)}</td>
                  <td className="text-right num">
                    <div>{fmtTokens(row.totalTokens)}</div>
                    {row.total > 1 && <div style={{ fontSize: 10.5, color: 'var(--text-quaternary)' }}>均 {fmtTokens(row.avgTokens)}</div>}
                  </td>
                  <td className="text-right num" style={{ color: cacheHit !== null && cacheHit >= 0.5 ? 'var(--pass-text)' : 'var(--text-secondary)' }}>
                    {cacheHit === null ? '—' : fmtPct(cacheHit)}
                  </td>
                  <td className="text-right num">
                    <DualCost
                      usd={row.avgCostUsd}
                      cny={row.avgCostCny}
                      usdToCny={usdToCny}
                      layout="stacked"
                      incompleteText={incompleteBadge}
                    />
                  </td>
                  <td className="text-right num">
                    {complete && row.costPerPassUsd !== null && row.costPerPassUsd !== undefined ? (
                      <DualCost
                        usd={row.costPerPassUsd}
                        cny={row.costPerPassCny}
                        usdToCny={usdToCny}
                        layout="stacked"
                      />
                    ) : <span style={{ color: 'var(--text-quaternary)' }}>{row.costIncomplete ? '缺价' : 'N/A'}</span>}
                  </td>
                  <td className="text-right num">
                    <span className={`badge badge-${fomTone}`} style={{ fontWeight: 700, minWidth: 46, justifyContent: 'center' }}>
                      {fmtFom(fom)}
                    </span>
                  </td>
                  <td className="text-right num">
                    {effCny !== null ? (
                      <DualCost
                        usd={effCny / usdToCny}
                        cny={effCny}
                        usdToCny={usdToCny}
                        layout="stacked"
                        cnyPrimary
                      />
                    ) : <span style={{ color: 'var(--text-quaternary)' }}>{row.costIncomplete ? '缺价' : 'N/A'}</span>}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </div>
  )
}
