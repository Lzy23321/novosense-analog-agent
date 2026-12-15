import React from 'react'
import { fmtCny, fmtCost } from '../api'

export function DualCost({
  usd,
  cny,
  usdToCny = 7.2,
  layout = 'inline',
  incompleteText,
  emptyText = '未配置价格',
  cnyPrimary = false,
}: {
  usd: number | null | undefined
  cny?: number | null
  usdToCny?: number
  layout?: 'inline' | 'stacked'
  incompleteText?: string | null
  emptyText?: string
  cnyPrimary?: boolean
}) {
  const hasUsd = typeof usd === 'number' && Number.isFinite(usd)
  const hasCny = typeof cny === 'number' && Number.isFinite(cny)
  if (!hasUsd && !hasCny) {
    return <span style={{ color: 'var(--text-quaternary)', fontSize: 12 }}>{emptyText}</span>
  }
  const rate = usdToCny || 7.2
  const resolvedUsd = hasUsd ? usd! : cny! / rate
  const resolvedCny = hasCny ? cny! : usd! * rate
  const uStr = resolvedUsd === 0 ? '$0.00' : fmtCost(resolvedUsd)
  const cStr = resolvedCny === 0 ? '¥0.00' : fmtCny(resolvedCny)
  const primary = cnyPrimary ? cStr : uStr
  const secondary = cnyPrimary ? uStr : cStr

  if (layout === 'stacked') {
    return (
      <div className="num" style={{ lineHeight: 1.35 }}>
        <div style={{ fontWeight: 600, color: 'var(--text-primary)' }}>{primary}</div>
        <div style={{ fontSize: 11, color: 'var(--text-secondary)' }}>{secondary}</div>
        {incompleteText && (
          <div style={{ fontSize: 10, color: 'var(--warn-text)' }}>{incompleteText}</div>
        )}
      </div>
    )
  }

  return (
    <span className="num" title={`${uStr} ≈ ${cStr}（汇率 1 USD = ¥${rate}）`}>
      <strong style={{ color: 'var(--text-primary)' }}>{primary}</strong>
      <span style={{ marginLeft: 4, fontSize: '0.88em', color: 'var(--text-secondary)', fontWeight: 500 }}>
        ({secondary})
      </span>
      {incompleteText && (
        <span className="badge badge-warn" style={{ marginLeft: 5, fontSize: 10 }}>{incompleteText}</span>
      )}
    </span>
  )
}
