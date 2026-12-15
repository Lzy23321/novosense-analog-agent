import React, { useMemo, useState } from 'react'
import { fmtCny, fmtCost, fmtDualCost, fmtFom, fmtMs, fmtPct, fmtSec, fmtSpeed, fmtTokens, modelVendor, shortModel, statusInfo, variantLabel } from '../api'
import type { HeatmapCell, ParetoPoint, StepPoint, TokenBreakdown } from '../types'

// Refined soft dsh-context inspired light palette (high clarity, zero harsh neon)
const TOKEN_COLORS: Record<string, string> = {
  input: '#60a5fa',      // soft sky blue
  cacheRead: '#cbd5e1',  // cool light slate (cached = low cost)
  cacheWrite: '#a78bfa', // gentle lavender
  output: '#2563eb',     // crisp engineering blue (active output)
}

export function TokenBreakdownBar({ tokens, compact = false }: { tokens: TokenBreakdown; compact?: boolean }) {
  const [hoverKey, setHoverKey] = useState<string | null>(null)
  const total = Math.max(1, tokens.total || (tokens.input + tokens.cacheRead + tokens.cacheWrite + tokens.output))
  const items = [
    { key: 'input', label: '新输入', value: tokens.input, color: TOKEN_COLORS.input },
    { key: 'cacheRead', label: '缓存命中', value: tokens.cacheRead, color: TOKEN_COLORS.cacheRead },
    { key: 'cacheWrite', label: '缓存写入', value: tokens.cacheWrite, color: TOKEN_COLORS.cacheWrite },
    { key: 'output', label: '模型输出', value: tokens.output, color: TOKEN_COLORS.output },
  ]
  const pct = (v: number) => `${(v / total * 100).toFixed(1)}%`
  const visible = items.filter(i => i.value > 0)

  return (
    <div>
      <div className="row-between" style={{ marginBottom: 8 }}>
        <span style={{ fontSize: compact ? 12 : 13, color: 'var(--text-secondary)', fontWeight: 500 }}>
          总计 <strong className="num" style={{ color: 'var(--text-primary)', fontSize: compact ? 13 : 14 }}>{fmtTokens(tokens.total)}</strong>
        </span>
        <span className="badge badge-pass">缓存命中 {fmtPct(tokens.cacheHitRate)}</span>
      </div>
      {/* dsh-context crisp white-gap segmented capsule bar */}
      <div style={{ display: 'flex', gap: 2, height: compact ? 10 : 12, width: '100%', background: '#f1f5f9', borderRadius: 6, overflow: 'hidden' }}>
        {visible.length === 0 ? (
          <div style={{ width: '100%', background: '#e2e8f0' }} />
        ) : visible.map(item => (
          <div
            key={item.key}
            title={`${item.label}: ${fmtTokens(item.value)} (${pct(item.value)})`}
            onMouseEnter={() => setHoverKey(item.key)}
            onMouseLeave={() => setHoverKey(null)}
            style={{
              flexGrow: item.value,
              minWidth: 4,
              background: item.color,
              opacity: hoverKey && hoverKey !== item.key ? 0.28 : 1,
              transition: 'opacity 0.12s',
              cursor: 'default',
            }}
          />
        ))}
      </div>
      <div className="seg-legend">
        {items.map(item => (
          <span
            key={item.key}
            className="seg-legend-item"
            onMouseEnter={() => setHoverKey(item.key)}
            onMouseLeave={() => setHoverKey(null)}
            style={{ opacity: hoverKey && hoverKey !== item.key ? 0.4 : 1, transition: 'opacity 0.12s', cursor: 'default' }}
          >
            <span className="seg-dot" style={{ background: item.color }} />
            <span>{item.label}</span>
            <strong className="num" style={{ color: 'var(--text-primary)' }}>{fmtTokens(item.value)}</strong>
            {!compact && <span style={{ color: 'var(--text-quaternary)' }}>({pct(item.value)})</span>}
          </span>
        ))}
      </div>
    </div>
  )
}

export function TimingSplitBar({
  wallMs, bootMs, modelMs, toolMs, hasSplit,
}: {
  wallMs: number
  bootMs?: number | null
  modelMs: number
  toolMs: number
  hasSplit: boolean
}) {
  const boot = bootMs && bootMs > 0 ? Math.min(bootMs, wallMs) : 0
  const segments = hasSplit
    ? [
        ...(boot > 0 ? [{ key: 'boot', label: '框架冷启动', value: boot, color: '#cbd5e1' }] : []),
        { key: 'model', label: '模型等待与生成', value: Math.max(1, modelMs), color: '#2563eb' },
        ...(toolMs > 0 ? [{ key: 'tool', label: '工具与仿真执行', value: toolMs, color: '#0d9488' }] : []),
      ]
    : [
        ...(boot > 0 ? [{ key: 'boot', label: '框架冷启动', value: boot, color: '#cbd5e1' }] : []),
        { key: 'all', label: '端到端执行耗时', value: Math.max(1, wallMs - boot), color: '#2563eb' },
      ]

  return (
    <div>
      <div style={{ display: 'flex', gap: 2, height: 10, width: '100%', background: '#f1f5f9', borderRadius: 5, overflow: 'hidden' }}>
        {segments.map(seg => (
          <div key={seg.key} title={`${seg.label}: ${fmtMs(seg.value)}`} style={{ flexGrow: seg.value, minWidth: 3, background: seg.color }} />
        ))}
      </div>
      <div className="seg-legend">
        {segments.map(seg => (
          <span key={seg.key} className="seg-legend-item">
            <span className="seg-dot" style={{ background: seg.color }} />
            <span>{seg.label}</span>
            <strong className="num" style={{ color: 'var(--text-primary)' }}>{fmtMs(seg.value)}</strong>
          </span>
        ))}
      </div>
    </div>
  )
}

function cleanModelName(model: string): string {
  const bare = shortModel(model)
  const slash = bare.lastIndexOf('/')
  return slash >= 0 ? bare.slice(slash + 1) : bare
}

function estimateTextWidth(text: string): number {
  let w = 0
  for (const ch of text) {
    w += ch.charCodeAt(0) > 127 ? 11.2 : 6.6
  }
  return Math.ceil(w) + 8
}

interface PlacedLabel {
  key: string
  cx: number
  cy: number
  lx: number
  ly: number
  w: number
  h: number
  anchor: 'start' | 'end' | 'middle'
  text: string
  needsLeader: boolean
}

function boxesOverlap(
  a: { x1: number; y1: number; x2: number; y2: number },
  b: { x1: number; y1: number; x2: number; y2: number },
  pad = 4,
): boolean {
  return !(a.x2 + pad <= b.x1 || b.x2 + pad <= a.x1 || a.y2 + pad <= b.y1 || b.y2 + pad <= a.y1)
}

function labelRect(lx: number, ly: number, w: number, h: number, anchor: 'start' | 'end' | 'middle') {
  const x1 = anchor === 'start' ? lx : anchor === 'end' ? lx - w : lx - w / 2
  const y1 = ly - h * 0.78
  return { x1, y1, x2: x1 + w, y2: y1 + h }
}

function buildLogTicks(minVal: number, maxVal: number): number[] {
  const nice: number[] = []
  const minExp = Math.floor(Math.log10(Math.max(1e-6, minVal)))
  const maxExp = Math.ceil(Math.log10(Math.max(1e-6, maxVal)))
  for (let exp = minExp; exp <= maxExp; exp++) {
    const base = Math.pow(10, exp)
    for (const mult of [1, 2, 5]) {
      const v = mult * base
      if (v >= minVal * 0.99 && v <= maxVal * 1.01) nice.push(v)
    }
  }
  if (nice.length >= 2 && nice.length <= 8) return nice
  if (nice.length > 8) {
    const step = Math.ceil(nice.length / 6)
    return nice.filter((_, i) => i % step === 0 || i === nice.length - 1)
  }
  const out: number[] = []
  for (let i = 0; i <= 4; i++) {
    out.push(minVal * Math.pow(maxVal / Math.max(minVal, 1e-6), i / 4))
  }
  return out
}

export function ParetoScatterChart({
  points,
  xAxis,
  onAxisChange,
}: {
  points: ParetoPoint[]
  xAxis: 'cost' | 'tokens' | 'time'
  onAxisChange: (axis: 'cost' | 'tokens' | 'time') => void
}) {
  const [hovered, setHovered] = useState<ParetoPoint | null>(null)
  const [hoverModel, setHoverModel] = useState<string | null>(null)
  const [lockedModel, setLockedModel] = useState<string | null>(null)
  const [scalePref, setScalePref] = useState<'auto' | 'log' | 'linear'>('auto')

  const W = 760
  const H = 350
  const pad = { top: 44, right: 32, bottom: 50, left: 56 }
  const innerW = W - pad.left - pad.right
  const innerH = H - pad.top - pad.bottom

  const xValOf = (p: ParetoPoint) => {
    if (xAxis === 'cost') return p.avgCostUsd ?? 0
    if (xAxis === 'tokens') return p.avgTokens
    return p.avgWallSec
  }
  const fmtCostTick = (usd: number) => {
    if (usd <= 0) return '$0'
    if (usd < 0.01) return `${usd.toFixed(4).replace(/0+$/, '')}`
    if (usd < 0.1) return `${usd.toFixed(3).replace(/0+$/, '')}`
    if (usd < 1) return `${usd.toFixed(2)}`
    if (usd < 10) return `${usd.toFixed(1)}`
    return `${Math.round(usd)}`
  }
  const positives = points.map(xValOf).filter(v => Number.isFinite(v) && v > 0)
  const minPos = positives.length ? Math.min(...positives) : (xAxis === 'cost' ? 0.001 : 1)
  const maxPos = positives.length ? Math.max(...positives) : (xAxis === 'cost' ? 0.1 : 10)
  const ratio = maxPos / Math.max(minPos, 1e-6)
  const useLog = scalePref === 'log' ? positives.length > 0 : scalePref === 'linear' ? false : (positives.length >= 2 && ratio >= 2.2)

  const xMin = useLog ? minPos * 0.68 : 0
  const xMax = useLog ? maxPos * 1.38 : Math.max(xAxis === 'cost' ? 0.001 : 1, maxPos * 1.18)
  const logMin = Math.log10(Math.max(xMin, 1e-6))
  const logMax = Math.log10(Math.max(xMax, xMin * 1.1, 1e-5))

  const sx = (v: number) => {
    if (useLog) {
      const clamped = Math.max(xMin, Math.min(xMax, v > 0 ? v : xMin))
      const t = (Math.log10(clamped) - logMin) / Math.max(1e-6, logMax - logMin)
      return pad.left + t * innerW
    }
    return pad.left + (Math.max(0, v) / Math.max(1e-6, xMax)) * innerW
  }

  // Padded Y domain [-0.06, 1.08] so 100% and 0% dots sit well inside the plot frame
  const yMinDom = -0.06
  const yMaxDom = 1.08
  const sy = (v: number) => {
    const clamped = Math.max(0, Math.min(1, v))
    const t = (clamped - yMinDom) / (yMaxDom - yMinDom)
    return pad.top + (1 - t) * innerH
  }

  // Artificial Analysis inspired distinct model palette
  const palette = ['#2563eb', '#0d9488', '#7c3aed', '#ea580c', '#db2777', '#16a34a', '#4f46e5', '#b45309', '#0f172a']
  const modelEntries = useMemo(() => {
    const map = new Map<string, string>()
    points.forEach(p => {
      if (!map.has(p.model)) map.set(p.model, palette[map.size % palette.length])
    })
    return [...map.entries()]
  }, [points])
  const modelColors = useMemo(() => new Map(modelEntries), [modelEntries])

  const hasMultipleVariants = useMemo(
    () => new Set(points.map(p => String(p.variant).replace('-', '_'))).size > 1,
    [points],
  )

  // Median X for "Most attractive quadrant" boundary (left half + >= 75% pass rate)
  const medianXVal = useMemo(() => {
    if (!positives.length) return xMax * 0.5
    const sorted = [...positives].sort((a, b) => a - b)
    const mid = Math.floor(sorted.length / 2)
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
  }, [positives, xMax])

  // Visual coordinates with tiny deterministic separation ONLY if two dots are literally on top of each other
  const visualCoords = useMemo(() => {
    const sorted = [...points].sort((a, b) => xValOf(a) - xValOf(b) || b.passRate - a.passRate || a.key.localeCompare(b.key))
    const coords = new Map<string, { cx: number; cy: number }>()
    const placed: Array<{ cx: number; cy: number }> = []
    for (const p of sorted) {
      let cx = sx(xValOf(p))
      let cy = sy(p.passRate)
      let attempts = 0
      while (attempts < 10 && placed.some(o => Math.hypot(o.cx - cx, o.cy - cy) < 10)) {
        attempts++
        const dir = attempts % 2 === 1 ? 1 : -1
        const step = Math.ceil(attempts / 2) * 5.5
        cx = Math.max(pad.left + 8, Math.min(W - pad.right - 8, sx(xValOf(p)) + dir * step))
      }
      coords.set(p.key, { cx, cy })
      placed.push({ cx, cy })
    }
    return coords
  }, [points, xAxis, useLog, xMin, xMax])

  // Pareto frontier (non-dominated upper-left envelope)
  const frontier = useMemo(() => {
    const sorted = [...points].sort((a, b) => {
      const xa = xValOf(a)
      const xb = xValOf(b)
      return xa - xb || b.passRate - a.passRate
    })
    const out: ParetoPoint[] = []
    let bestY = -1
    for (const p of sorted) {
      if (p.passRate > bestY + 1e-6) {
        out.push(p)
        bestY = p.passRate
      }
    }
    return out
  }, [points, xAxis])
  const frontierKeys = useMemo(() => new Set(frontier.map(f => f.key)), [frontier])

  const vendorByModel = useMemo(() => {
    const map = new Map<string, { id: string; label: string }>()
    for (const p of points) {
      if (!map.has(p.model)) map.set(p.model, modelVendor(p.model))
    }
    return map
  }, [points])
  const distinctVendorCount = useMemo(
    () => new Set([...vendorByModel.values()].map(v => v.id)).size,
    [vendorByModel],
  )
  // Valid same-model A/B pairs for hover tooltip comparison (no lines drawn on canvas)
  const abPeerMap = useMemo(() => {
    const map = new Map<string, ParetoPoint>()
    for (const p of points) {
      const v = String(p.variant).replace('-', '_')
      if (v !== 'with_skill' && v !== 'without_skill') continue
      const want = v === 'with_skill' ? 'without_skill' : 'with_skill'
      const peer = points.find(o => o.model === p.model && String(o.variant).replace('-', '_') === want)
      if (peer) map.set(p.key, peer)
    }
    return map
  }, [points])

  // 2D collision-avoidance label solver with leader lines (handles all-100% clusters cleanly)
  const placedLabels = useMemo<PlacedLabel[]>(() => {
    if (points.length === 0) return []
    const ordered = [...points].sort((a, b) => {
      const ca = visualCoords.get(a.key)!
      const cb = visualCoords.get(b.key)!
      return ca.cx - cb.cx || ca.cy - cb.cy
    })
    const dots = ordered.map(p => visualCoords.get(p.key)!)
    const placedRects: Array<{ x1: number; y1: number; x2: number; y2: number }> = []
    const results: PlacedLabel[] = []
    const labelH = 18
    const minXBound = pad.left + 4
    const maxXBound = W - 10
    const minYBound = 14
    const maxYBound = H - pad.bottom - 4

    // Candidate offsets arranged in radial tiers + deep vertical staircase for crowded 100% top row
    const candidateOffsets: Array<{ dx: number; dy: number; anchor: 'start' | 'end' | 'middle' }> = [
      { dx: 0, dy: -14, anchor: 'middle' },
      { dx: 11, dy: -10, anchor: 'start' },
      { dx: -11, dy: -10, anchor: 'end' },
      { dx: 11, dy: 16, anchor: 'start' },
      { dx: -11, dy: 16, anchor: 'end' },
      { dx: 0, dy: 20, anchor: 'middle' },
      { dx: 14, dy: 4, anchor: 'start' },
      { dx: -14, dy: 4, anchor: 'end' },
      // Tier 2 & 3 staircase slots (crucial when 4-8 models all sit at 100%)
      { dx: 10, dy: 34, anchor: 'start' },
      { dx: -10, dy: 34, anchor: 'end' },
      { dx: 0, dy: -30, anchor: 'middle' },
      { dx: 14, dy: 54, anchor: 'start' },
      { dx: -14, dy: 54, anchor: 'end' },
      { dx: 0, dy: 54, anchor: 'middle' },
      { dx: 18, dy: 74, anchor: 'start' },
      { dx: -18, dy: 74, anchor: 'end' },
      { dx: 0, dy: 74, anchor: 'middle' },
      { dx: 18, dy: 94, anchor: 'start' },
      { dx: -18, dy: 94, anchor: 'end' },
      { dx: 18, dy: 114, anchor: 'start' },
      { dx: -18, dy: 114, anchor: 'end' },
      { dx: 18, dy: -46, anchor: 'start' },
      { dx: -18, dy: -46, anchor: 'end' },
    ]

    for (const p of ordered) {
      const { cx, cy } = visualCoords.get(p.key)!
      const normVar = String(p.variant).replace('-', '_')
      const varTag = hasMultipleVariants
        ? (normVar === 'with_skill' ? ' · 技能' : normVar === 'without_skill' ? ' · 无技能' : ` · ${variantLabel(p.variant)}`)
        : ''
      const text = `${cleanModelName(p.model)}${varTag}`
      const w = estimateTextWidth(text)

      let best = { lx: cx + 11, ly: cy + 16, anchor: 'start' as 'start' | 'end' | 'middle', score: Infinity, rect: labelRect(cx + 11, cy + 16, w, labelH, 'start') }

      for (const cand of candidateOffsets) {
        let lx = cx + cand.dx
        let ly = cy + cand.dy
        const anchor = cand.anchor
        let rect = labelRect(lx, ly, w, labelH, anchor)

        // Clamp horizontally into SVG bounds
        if (rect.x1 < minXBound) {
          const shift = minXBound - rect.x1
          lx += shift
          rect = labelRect(lx, ly, w, labelH, anchor)
        } else if (rect.x2 > maxXBound) {
          const shift = rect.x2 - maxXBound
          lx -= shift
          rect = labelRect(lx, ly, w, labelH, anchor)
        }
        // Clamp vertically into SVG bounds
        if (rect.y1 < minYBound) {
          ly += (minYBound - rect.y1)
          rect = labelRect(lx, ly, w, labelH, anchor)
        } else if (rect.y2 > maxYBound) {
          ly -= (rect.y2 - maxYBound)
          rect = labelRect(lx, ly, w, labelH, anchor)
        }

        let score = Math.hypot(lx - cx, ly - cy) * 0.45
        if (rect.x1 < minXBound || rect.x2 > maxXBound || rect.y1 < minYBound || rect.y2 > maxYBound) score += 2000
        for (const prev of placedRects) {
          if (boxesOverlap(rect, prev, 6)) score += 1000
        }
        for (const d of dots) {
          const dotBox = { x1: d.cx - 8, y1: d.cy - 8, x2: d.cx + 8, y2: d.cy + 8 }
          if (boxesOverlap(rect, dotBox, 2)) score += 350
        }
        if (score < best.score) best = { lx, ly, anchor, score, rect }
      }

      placedRects.push(best.rect)
      const nearX = Math.max(best.rect.x1, Math.min(cx, best.rect.x2))
      const nearY = Math.max(best.rect.y1, Math.min(cy, best.rect.y2))
      const dist = Math.hypot(nearX - cx, nearY - cy)
      results.push({
        key: p.key,
        cx,
        cy,
        lx: best.lx,
        ly: best.ly,
        w,
        h: labelH,
        anchor: best.anchor,
        text,
        needsLeader: dist > 13,
      })
    }
    return results
  }, [points, visualCoords, hasMultipleVariants])

  const labelByKey = useMemo(() => new Map(placedLabels.map(l => [l.key, l])), [placedLabels])

  const xTicks = useMemo(() => {
    if (useLog) return buildLogTicks(xMin, xMax)
    return [0, 0.25, 0.5, 0.75, 1].map(f => xMax * f)
  }, [useLog, xMin, xMax])

  const validLockedModel = lockedModel && points.some(p => p.model === lockedModel) ? lockedModel : null
  const focusModel = hovered?.model ?? hoverModel ?? validLockedModel
  const focusVendorId = focusModel ? (vendorByModel.get(focusModel)?.id ?? null) : null
  const focusTierOf = (p: ParetoPoint): 'none' | 'current' | 'sameModel' | 'sameVendor' | 'dim' => {
    if (!focusModel) return 'none'
    if (hovered?.key === p.key) return 'current'
    if (p.model === focusModel) return 'sameModel'
    const pv = vendorByModel.get(p.model)?.id ?? null
    if (focusVendorId && pv === focusVendorId) {
      // If all models in batch share 1 vendor, gently dim same-vendor peers so same-model variants stand out
      return distinctVendorCount <= 1 ? 'sameVendor' : 'sameVendor'
    }
    return 'dim'
  }
  const opacityForTier = (tier: ReturnType<typeof focusTierOf>) => {
    if (tier === 'none' || tier === 'current' || tier === 'sameModel') return 1
    if (tier === 'sameVendor') return distinctVendorCount <= 1 ? 0.55 : 0.92
    return 0.18
  }
  const attractiveRightX = Math.max(pad.left + innerW * 0.25, Math.min(pad.left + innerW * 0.65, sx(medianXVal)))
  const y75 = sy(0.75)
  const y50 = sy(0.5)

  return (
    <div>
      {/* Controls Row */}
      <div className="row-between" style={{ marginBottom: 10, flexWrap: 'wrap', gap: 8 }}>
        <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
          <button type="button" className={`chip-btn ${xAxis === 'cost' ? 'active' : ''}`} onClick={() => onAxisChange('cost')}>
            通过率 vs 单题费用 (Cost/Task)
          </button>
          <button type="button" className={`chip-btn ${xAxis === 'tokens' ? 'active' : ''}`} onClick={() => onAxisChange('tokens')}>
            通过率 vs 平均 Token
          </button>
          <button type="button" className={`chip-btn ${xAxis === 'time' ? 'active' : ''}`} onClick={() => onAxisChange('time')}>
            通过率 vs 平均耗时
          </button>
          <span style={{ width: 1, height: 16, background: 'var(--border-default)', marginInline: 2 }} />
          <button
            type="button"
            className={`chip-btn ${useLog ? 'active' : ''}`}
            title="对数坐标更适合拉开展开耗时或 Token 差距较大的模型"
            onClick={() => setScalePref(useLog ? 'linear' : 'log')}
          >
            {useLog ? '对数坐标' : '线性坐标'}
          </button>
        </div>

        {/* Artificial Analysis style Legend Row 1 */}
        <div className="row" style={{ gap: 12, fontSize: 11.5, color: 'var(--text-tertiary)', flexWrap: 'wrap' }}>
          <span className="row" style={{ gap: 5 }}>
            <span style={{ width: 11, height: 11, borderRadius: 2, background: 'rgba(34, 197, 94, 0.16)', border: '1px solid rgba(34, 197, 94, 0.35)', display: 'inline-block' }} />
            最优象限
          </span>
          <span className="row" style={{ gap: 5 }}>
            <svg width="18" height="8" aria-hidden="true"><line x1="0" y1="4" x2="18" y2="4" stroke="#0f172a" strokeWidth="1.8" strokeDasharray="2 3" /></svg>
            Pareto 前沿
          </span>
          <span>● 带技能 · ○ 不带技能</span>
        </div>
      </div>

      {/* Artificial Analysis style Legend Row 2: Model Color Dots */}
      {modelEntries.length > 0 && (
        <div className="row" style={{ gap: '6px 14px', flexWrap: 'wrap', marginBottom: 8, fontSize: 11.5 }}>
          {modelEntries.map(([model, color]) => {
            const isSelf = focusModel === model
            const isSameVendor = !!focusVendorId && vendorByModel.get(model)?.id === focusVendorId
            const isLocked = validLockedModel === model
            const opacity = !focusModel ? 1 : isSelf ? 1 : isSameVendor ? (distinctVendorCount <= 1 ? 0.6 : 0.92) : 0.3
            return (
              <button
                key={model}
                type="button"
                className="row"
                title="悬停高亮同厂模型 · 点击锁定/解除"
                style={{
                  gap: 5,
                  cursor: 'pointer',
                  background: isLocked ? 'var(--accent-soft)' : 'transparent',
                  border: isLocked ? '1px solid var(--accent)' : '1px solid transparent',
                  borderRadius: 99,
                  padding: '1px 7px',
                  font: 'inherit',
                  color: isSelf || isSameVendor ? 'var(--text-primary)' : 'var(--text-secondary)',
                  fontWeight: isSelf ? 700 : isSameVendor ? 600 : 400,
                  opacity,
                  transition: 'opacity 0.12s',
                }}
                onMouseEnter={() => setHoverModel(model)}
                onMouseLeave={() => setHoverModel(null)}
                onClick={() => setLockedModel(prev => prev === model ? null : model)}
              >
                <span style={{ width: 8, height: 8, borderRadius: '50%', background: color, display: 'inline-block', flexShrink: 0 }} />
                <span>{cleanModelName(model)}</span>
                {isLocked && <span style={{ fontSize: 10, color: 'var(--accent)' }}>锁定</span>}
              </button>
            )
          })}
          {validLockedModel && (
            <button
              type="button"
              className="btn btn-xs btn-ghost"
              style={{ fontSize: 11, padding: '1px 6px' }}
              onClick={() => setLockedModel(null)}
            >
              取消锁定
            </button>
          )}
        </div>
      )}

      {points.length === 0 ? (
        <div className="empty-state" style={{ padding: 28 }}>暂无可视化数据</div>
      ) : xAxis === 'cost' && positives.length === 0 ? (
        <div className="empty-state" style={{ padding: 28 }}>当前批次暂无费用数据，请在「题库与公式 → 模型价目表与汇率」补充单价，或切换至 Token / 耗时视图</div>
      ) : (
        <div>
          <svg viewBox={`0 0 ${W} ${H}`} width="100%" style={{ display: 'block', maxHeight: 370, overflow: 'visible' }} onClick={e => { if (e.target === e.currentTarget) setLockedModel(null) }}>
            {/* Base plot canvas */}
            <rect x={pad.left} y={pad.top} width={innerW} height={innerH} fill="#ffffff" stroke="rgba(15,23,42,0.08)" strokeWidth={1} rx={4} />

            {/* Most attractive quadrant (upper-left: high pass rate + low cost/time) */}
            <rect
              x={pad.left + 1}
              y={pad.top + 1}
              width={Math.max(0, attractiveRightX - pad.left - 1)}
              height={Math.max(0, y75 - pad.top - 1)}
              fill="rgba(34, 197, 94, 0.09)"
            />

            {/* Lower-right muted quadrant */}
            <rect
              x={attractiveRightX}
              y={y50}
              width={Math.max(0, W - pad.right - attractiveRightX - 1)}
              height={Math.max(0, H - pad.bottom - y50 - 1)}
              fill="rgba(15, 23, 42, 0.025)"
            />

            {/* Y-axis gridlines & labels */}
            {[0, 0.25, 0.5, 0.75, 1].map(tick => (
              <g key={tick}>
                <line
                  x1={pad.left} y1={sy(tick)} x2={W - pad.right} y2={sy(tick)}
                  stroke={tick === 0 || tick === 1 ? 'rgba(15,23,42,0.12)' : 'rgba(15,23,42,0.06)'}
                  strokeWidth={1}
                />
                <text x={pad.left - 10} y={sy(tick) + 4} textAnchor="end" fontSize={11} fill="#64748b">{`${Math.round(tick * 100)}%`}</text>
              </g>
            ))}

            {/* X-axis gridlines & labels */}
            {xTicks.map((v, i) => {
              const x = sx(v)
              return (
                <g key={`${i}-${v}`}>
                  <line
                    x1={x} y1={pad.top} x2={x} y2={H - pad.bottom}
                    stroke="rgba(15,23,42,0.05)"
                    strokeWidth={1}
                  />
                  <line x1={x} y1={H - pad.bottom} x2={x} y2={H - pad.bottom + 4} stroke="#cbd5e1" strokeWidth={1} />
                  <text x={x} y={H - pad.bottom + 18} textAnchor="middle" fontSize={11} fill="#64748b">
                    {xAxis === 'cost' ? fmtCostTick(v) : xAxis === 'tokens' ? fmtTokens(v) : fmtSec(v)}
                  </text>
                </g>
              )
            })}

            {/* Axis Titles */}
            <text x={pad.left + innerW / 2} y={H - 8} textAnchor="middle" fontSize={11.5} fill="#475569" fontWeight={500}>
              {xAxis === 'cost'
                ? `单题平均 API 费用 Cost per Task (USD, ${useLog ? '对数刻度' : '线性刻度'})`
                : xAxis === 'tokens'
                  ? `平均单题 Token 消耗（${useLog ? '对数刻度' : '线性刻度'}）`
                  : `平均单题耗时（${useLog ? '对数刻度' : '线性刻度'}）`}
            </text>
            <text
              x={14}
              y={pad.top + innerH / 2}
              textAnchor="middle"
              fontSize={11}
              fill="#64748b"
              transform={`rotate(-90 14 ${pad.top + innerH / 2})`}
            >
              任务通过率
            </text>

            {/* Dotted Pareto frontier line */}
            {frontier.length >= 2 && (
              <polyline
                fill="none"
                stroke="#0f172a"
                strokeWidth={1.8}
                strokeDasharray="2 4"
                opacity={focusModel ? 0.3 : 0.78}
                points={frontier.map(p => {
                  const c = visualCoords.get(p.key)!
                  return `${c.cx},${c.cy}`
                }).join(' ')}
              />
            )}

            {/* Leader lines (drawn behind dots and labels) */}
            {placedLabels.map(lbl => {
              if (!lbl.needsLeader) return null
              const pt = points.find(p => p.key === lbl.key)
              const tier = pt ? focusTierOf(pt) : 'none'
              const dimmed = tier === 'dim'
              const rect = labelRect(lbl.lx, lbl.ly, lbl.w, lbl.h, lbl.anchor)
              const tx = Math.max(rect.x1, Math.min(lbl.cx, rect.x2))
              const ty = Math.max(rect.y1, Math.min(lbl.cy, rect.y2))
              return (
                <line
                  key={`leader-${lbl.key}`}
                  x1={lbl.cx}
                  y1={lbl.cy}
                  x2={tx}
                  y2={ty}
                  stroke="#94a3b8"
                  strokeWidth={1}
                  opacity={dimmed ? 0.18 : 0.75}
                />
              )
            })}

            {/* Data Dots */}
            {points.map(p => {
              const { cx, cy } = visualCoords.get(p.key)!
              const color = modelColors.get(p.model) ?? '#2563eb'
              const normVar = String(p.variant).replace('-', '_')
              const isWithSkill = normVar === 'with_skill' || normVar === 'custom'
              const onFrontier = frontierKeys.has(p.key)
              const isHover = hovered?.key === p.key
              const tier = focusTierOf(p)
              const dotOpacity = opacityForTier(tier)
              const emphasize = tier === 'current' || tier === 'sameModel'

              return (
                <g
                  key={`dot-${p.key}`}
                  tabIndex={0}
                  role="button"
                  aria-label={`${p.model} ${variantLabel(p.variant)}`}
                  style={{ cursor: 'pointer', outline: 'none' }}
                  onMouseEnter={() => setHovered(p)}
                  onMouseLeave={() => setHovered(null)}
                  onFocus={() => setHovered(p)}
                  onBlur={() => setHovered(null)}
                  onClick={e => { e.stopPropagation(); setLockedModel(prev => prev === p.model ? null : p.model) }}
                  onKeyDown={e => {
                    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setLockedModel(prev => prev === p.model ? null : p.model) }
                    if (e.key === 'Escape') setLockedModel(null)
                  }}
                >
                  <circle cx={cx} cy={cy} r={12} fill="transparent" />
                  {(isHover || emphasize) && (
                    <circle cx={cx} cy={cy} r={isHover ? 10.5 : 8.5} fill="none" stroke={color} strokeWidth={1.6} opacity={0.45} />
                  )}
                  <circle
                    cx={cx}
                    cy={cy}
                    r={isHover ? 7.5 : emphasize ? 6.5 : onFrontier ? 6 : 5.5}
                    fill={isWithSkill ? color : '#ffffff'}
                    stroke={isWithSkill ? '#ffffff' : color}
                    strokeWidth={isWithSkill ? 2 : 2.3}
                    opacity={dotOpacity}
                  />
                </g>
              )
            })}

            {/* Non-overlapping Labels (drawn on top) */}
            {points.map(p => {
              const lbl = labelByKey.get(p.key)
              if (!lbl) return null
              const isHover = hovered?.key === p.key
              const tier = focusTierOf(p)
              const lblOpacity = opacityForTier(tier)
              const onFrontier = frontierKeys.has(p.key)
              return (
                <text
                  key={`lbl-${p.key}`}
                  x={lbl.lx}
                  y={lbl.ly}
                  textAnchor={lbl.anchor}
                  fontSize={11}
                  fill={tier === 'current' || tier === 'sameModel' ? '#0f172a' : '#334155'}
                  fontWeight={isHover || tier === 'sameModel' || onFrontier ? 600 : 500}
                  opacity={lblOpacity}
                  style={{
                    cursor: 'pointer',
                    paintOrder: 'stroke',
                    stroke: '#ffffff',
                    strokeWidth: 3.5,
                    strokeLinejoin: 'round',
                  }}
                  onMouseEnter={() => setHovered(p)}
                  onMouseLeave={() => setHovered(null)}
                >
                  {lbl.text}
                </text>
              )
            })}
          </svg>

          {hovered && (
            <div style={{
              marginTop: 8, padding: '8px 12px', borderRadius: 8,
              background: '#f8fafc', border: '1px solid var(--border-subtle)',
              display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 14, fontSize: 12,
            }}>
              <strong>{hovered.model}</strong>
              <span className="badge badge-accent">{variantLabel(hovered.variant)}</span>
              <span>通过率 <strong className="num">{fmtPct(hovered.passRate)}</strong></span>
              <span>均耗时 <strong className="num">{fmtSec(hovered.avgWallSec)}</strong></span>
              <span>均 Token <strong className="num">{fmtTokens(hovered.avgTokens)}</strong></span>
              <span>速度 <strong className="num">{fmtSpeed(hovered.avgTokPerSec)}</strong></span>
              <span className="badge badge-muted">{vendorByModel.get(hovered.model)?.label}</span>
              {hovered.avgCostUsd !== null && hovered.avgCostUsd !== undefined && (
                <span>Cost/Task <strong className="num">{fmtDualCost(hovered.avgCostUsd, hovered.avgCostCny)}</strong></span>
              )}
              {hovered.agentFom !== null && hovered.agentFom !== undefined && (
                <span>Agent FoM <strong className="num" style={{ color: 'var(--accent)' }}>{fmtFom(hovered.agentFom)}</strong></span>
              )}
              {hovered.effectiveCostPerPassCny !== null && hovered.effectiveCostPerPassCny !== undefined && (
                <span>综合成本/次 <strong className="num">{fmtCny(hovered.effectiveCostPerPassCny)}</strong></span>
              )}
              {(() => {
                const peer = abPeerMap.get(hovered.key)
                if (!peer) return null
                const dPass = (hovered.passRate - peer.passRate) * 100
                const dSec = hovered.avgWallSec - peer.avgWallSec
                return (
                  <span style={{ color: 'var(--text-secondary)' }}>
                    对比{variantLabel(peer.variant)}：通过率 <strong className="num">{dPass >= 0 ? '+' : ''}{dPass.toFixed(0)}%</strong> · 耗时 <strong className="num">{dSec >= 0 ? '+' : ''}{dSec.toFixed(1)}s</strong>
                  </span>
                )
              })()}
              <span style={{ color: 'var(--text-tertiary)' }}>样本 {hovered.totalTrials} 次</span>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

export function ContextTimelineChart({
  steps,
  hasStepTokens,
  selectedStep,
  onSelectStep,
}: {
  steps: StepPoint[]
  hasStepTokens: boolean
  selectedStep: number | null
  onSelectStep: (step: number | null) => void
}) {
  const [mode, setMode] = useState<'total' | 'delta'>('total')

  if (!steps.length) {
    return <div className="empty-state" style={{ padding: 20 }}>暂无步骤时间线数据</div>
  }

  const values = steps.map(s => {
    if (!hasStepTokens) return s.tools.length
    return mode === 'total' ? s.context : Math.max(0, s.deltaContext)
  })
  const maxV = Math.max(1, ...values)
  const W = Math.max(460, steps.length * 54)
  const H = 156
  const padTop = 24
  const padBottom = 30
  const barAreaH = H - padTop - padBottom

  return (
    <div>
      <div className="row-between" style={{ marginBottom: 10 }}>
        <div className="row" style={{ gap: 6 }}>
          {hasStepTokens ? (
            <>
              <button type="button" className={`chip-btn ${mode === 'total' ? 'active' : ''}`} onClick={() => setMode('total')}>
                总上下文 (Total)
              </button>
              <button type="button" className={`chip-btn ${mode === 'delta' ? 'active' : ''}`} onClick={() => setMode('delta')}>
                单步新增 (Delta)
              </button>
            </>
          ) : (
            <span className="badge badge-muted">历史批次无步级 Token 埋点 · 按每步工具调用次数呈现（新跑批次将显示完整步级上下文曲线）</span>
          )}
        </div>
        {selectedStep !== null && (
          <button type="button" className="btn btn-xs btn-ghost" onClick={() => onSelectStep(null)}>
            取消筛选 Step {selectedStep}
          </button>
        )}
      </div>

      <div style={{ overflowX: 'auto' }}>
        <svg viewBox={`0 0 ${W} ${H}`} width="100%" height={H} style={{ minWidth: Math.min(W, 480), display: 'block' }}>
          {[0.5, 1].map(frac => (
            <line key={frac} x1={0} y1={padTop + barAreaH * (1 - frac)} x2={W} y2={padTop + barAreaH * (1 - frac)} stroke="rgba(15,23,42,0.05)" strokeWidth={1} />
          ))}
          <line x1={0} y1={padTop + barAreaH} x2={W} y2={padTop + barAreaH} stroke="rgba(15,23,42,0.12)" strokeWidth={1} />
          {steps.map((s, idx) => {
            const val = values[idx]
            const barH = Math.max(6, (val / maxV) * barAreaH)
            const slotW = W / steps.length
            const barW = Math.min(32, slotW * 0.56)
            const x = idx * slotW + (slotW - barW) / 2
            const y = padTop + barAreaH - barH
            const active = selectedStep === s.step
            const fill = active ? '#1d4ed8' : (mode === 'delta' && hasStepTokens ? '#8b5cf6' : '#60a5fa')
            return (
              <g
                key={s.step}
                style={{ cursor: 'pointer' }}
                onClick={() => onSelectStep(active ? null : s.step)}
              >
                <rect
                  x={x}
                  y={y}
                  width={barW}
                  height={barH}
                  rx={5}
                  fill={fill}
                  opacity={selectedStep === null || active ? 1 : 0.35}
                >
                  <title>{`Step ${s.step}: ${hasStepTokens ? `上下文 ${fmtTokens(s.context)} (Δ ${fmtTokens(s.deltaContext)}), 输出 ${fmtTokens(s.output)}${s.outputTokPerSec ? `, ${s.outputTokPerSec} tok/s` : ''}` : `${s.tools.length} 次工具调用`}`}</title>
                </rect>
                <text x={x + barW / 2} y={y - 6} textAnchor="middle" fontSize={11} fill="#475569" fontWeight={active ? 600 : 500}>
                  {hasStepTokens ? fmtTokens(val) : `${val}次`}
                </text>
                <text x={x + barW / 2} y={H - 10} textAnchor="middle" fontSize={11} fill={active ? '#2563eb' : '#64748b'} fontWeight={active ? 700 : 500}>
                  Step {s.step}
                </text>
              </g>
            )
          })}
        </svg>
      </div>
    </div>
  )
}

export function CaseHeatmapMatrix({
  models,
  cases,
  cells,
  onSelectCell,
  onAnalyzeGroup,
}: {
  models: Array<{ key: string; model: string; variant: string }>
  cases: Array<{ caseId: string; title: string; category: string; categoryName: string }>
  cells: HeatmapCell[]
  onSelectCell?: (cell: HeatmapCell) => void
  onAnalyzeGroup?: (caseId: string, model: string, variant: string) => void
}) {
  const [hoverPos, setHoverPos] = useState<{ caseId: string; modelKey: string } | null>(null)
  const [expandedCellKey, setExpandedCellKey] = useState<string | null>(null)
  const cellMap = useMemo(() => {
    const map = new Map<string, HeatmapCell[]>()
    for (const c of cells) {
      const k = `${c.caseId}__${c.model}::${c.variant}`
      const arr = map.get(k) ?? []
      arr.push(c)
      map.set(k, arr)
    }
    return map
  }, [cells])

  if (!models.length || !cases.length) {
    return <div className="empty-state" style={{ padding: 28 }}>暂无热力矩阵数据</div>
  }

  return (
    <div className="heatmap-scroll">
      <table className="heatmap-table">
        <thead>
          <tr>
            <th style={{ minWidth: 230 }}>测试题目</th>
            {models.map(m => (
              <th key={m.key} className={`model-col ${hoverPos?.modelKey === m.key ? 'col-hl' : ''}`}>
                <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-primary)' }}>{shortModel(m.model)}</div>
                <div style={{ fontSize: 10.5, fontWeight: 400, color: 'var(--text-tertiary)' }}>{variantLabel(m.variant)}</div>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {cases.map(cs => (
            <tr key={cs.caseId}>
              <td className={hoverPos?.caseId === cs.caseId ? 'row-hl' : ''} style={{ padding: '5px 8px' }}>
                <div style={{ fontWeight: 600, color: 'var(--text-primary)', fontSize: 12.5, maxWidth: 250, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={`${cs.title} (${cs.caseId})`}>
                  {cs.title || cs.caseId}
                </div>
                <div className="mono" style={{ fontSize: 10.5, color: 'var(--text-quaternary)' }}>{cs.caseId}</div>
              </td>
              {models.map(m => {
                const list = cellMap.get(`${cs.caseId}__${m.key}`) ?? []
                if (!list.length) {
                  return <td key={m.key}><div className="heatmap-cell muted">—</div></td>
                }
                const first = list[0]
                const passCount = list.filter(x => x.passed).length
                const info = list.length === 1
                  ? statusInfo(first.status, first.passed)
                  : passCount === list.length
                    ? { label: `${passCount}/${list.length}`, tone: 'pass' as const }
                    : passCount === 0
                      ? { label: `${passCount}/${list.length}`, tone: 'fail' as const }
                      : { label: `${passCount}/${list.length}`, tone: 'warn' as const }

                const avgTok = list.reduce((s, x) => s + x.tokensTotal, 0) / list.length
                const avgSec = list.reduce((s, x) => s + x.wallSec, 0) / list.length
                return (
                  <td key={m.key}>
                    <div
                      className={`heatmap-cell ${info.tone}`}
                      onMouseEnter={() => setHoverPos({ caseId: cs.caseId, modelKey: m.key })}
                      onMouseLeave={() => setHoverPos(null)}
                      onClick={() => {
                        if (list.length > 1) {
                          const cellKey = `${cs.caseId}__${m.key}`
                          setExpandedCellKey(prev => prev === cellKey ? null : cellKey)
                        } else {
                          onSelectCell?.(first)
                        }
                      }}
                      title={`${cs.caseId} · ${m.model} (${variantLabel(m.variant)})\n结果: ${info.label}${first.diagnosisLabel ? ` · ${first.diagnosisLabel}` : ''}\nToken: ${fmtTokens(avgTok)} · 耗时: ${fmtSec(avgSec)}${first.outputTokPerSec ? ` · ${first.outputTokPerSec} tok/s` : ''}`}
                    >
                      <div style={{ fontWeight: 600, fontSize: 12 }}>{info.label}</div>
                      <div style={{ fontSize: 10.5, opacity: 0.85 }}>{fmtTokens(avgTok)} · {fmtSec(avgSec)}</div>
                    </div>
                  </td>
                )
              })}
            </tr>
          ))}
        </tbody>
      </table>
      {expandedCellKey && (() => {
        const list = cellMap.get(expandedCellKey) ?? []
        if (list.length <= 1) return null
        const sample = list[0]
        return (
          <div style={{ marginTop: 10, padding: '10px 12px', borderRadius: 8, background: 'var(--bg-subtle)', border: '1px solid var(--border-default)' }}>
            <div className="row-between" style={{ marginBottom: 8, flexWrap: 'wrap', gap: 6 }}>
              <div style={{ fontSize: 12.5 }}>
                <strong>{sample.caseTitle || sample.caseId}</strong>
                <span style={{ marginLeft: 8, color: 'var(--text-secondary)' }}>{shortModel(sample.model)} · {variantLabel(sample.variant)}（共 {list.length} 轮重复试跑，点击任一轮进入轨迹详情）</span>
              </div>
              <div className="row" style={{ gap: 6 }}>
                {onAnalyzeGroup && (
                  <button
                    type="button"
                    className="btn btn-xs btn-primary"
                    onClick={() => onAnalyzeGroup(sample.caseId, sample.model, sample.variant)}
                  >
                    AI 分析这 {list.length} 轮
                  </button>
                )}
                <button type="button" className="btn btn-xs" onClick={() => setExpandedCellKey(null)}>收起</button>
              </div>
            </div>
            <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
              {[...list].sort((a, b) => a.repeat - b.repeat).map((cell, idx) => {
                const st = statusInfo(cell.status, cell.passed)
                return (
                  <button
                    key={cell.trialId ?? idx}
                    type="button"
                    className="btn btn-sm"
                    style={{ background: '#ffffff', gap: 6 }}
                    onClick={() => onSelectCell?.(cell)}
                  >
                    <span className="mono" style={{ fontWeight: 700 }}>R{cell.repeat}</span>
                    <span className={`badge badge-${st.tone}`}>{st.label}</span>
                    <span className="num" style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>{fmtSec(cell.wallSec)} · {fmtTokens(cell.tokensTotal)}</span>
                  </button>
                )
              })}
            </div>
          </div>
        )
      })()}
    </div>
  )
}
