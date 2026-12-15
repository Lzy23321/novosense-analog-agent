import React, { useState } from 'react'
import { ChevronDown, ChevronRight, Trash2 } from 'lucide-react'
import type { GraderCatalogItem } from '../types'

function humanSummary(g: Record<string, any>, cat?: GraderCatalogItem): string {
  const t = g.type
  if (t === 'numeric_tolerance') {
    const exp = Number(g.expected)
    const rel = g.tolerance !== undefined ? Number(g.tolerance) : 0.05
    if (!Number.isFinite(exp)) return '⚠️ 未设置目标值 expected'
    const absTol = g.absTolerance !== undefined ? Number(g.absTolerance) : Math.abs(exp) * rel
    const unit = g.unit ? ` ${g.unit}` : ''
    const scale = String(g.unit || '').toLowerCase() === 'mhz' && Math.abs(exp) >= 1e5 ? 1e6 : 1
    const lo = ((exp - absTol) / scale).toFixed(3).replace(/\.?0+$/, '')
    const hi = ((exp + absTol) / scale).toFixed(3).replace(/\.?0+$/, '')
    const target = (exp / scale).toFixed(3).replace(/\.?0+$/, '')
    return `目标 ${target}${unit}（容差 ${g.absTolerance !== undefined ? `±${absTol}` : `±${(rel * 100).toFixed(1)}%`}，接受范围 ${lo} – ${hi}${unit}）`
  }
  if (t === 'text_contains_all') {
    const vals = Array.isArray(g.values) ? g.values : []
    return vals.length ? `必须全部包含 ${vals.length} 个词：${vals.join(' · ')}` : '⚠️ 关键词为空'
  }
  if (t === 'text_contains_any') {
    const vals = Array.isArray(g.values) ? g.values : []
    return vals.length ? `至少命中其一：${vals.join(' / ')}` : '⚠️ 候选词为空'
  }
  if (t === 'text_not_contains') {
    const vals = Array.isArray(g.values) ? g.values : []
    return vals.length ? `禁止出现：${vals.join(' · ')}` : '未配置禁止词'
  }
  if (t === 'text_regex') {
    return g.pattern ? `正则匹配 /${g.pattern}/${g.flags ?? 'i'}` : '⚠️ 未填写正则表达式'
  }
  if (t === 'opamp_specs') {
    const s = g.specs ?? {}
    const parts = [
      s.minGainDb !== undefined ? `Gain≥${s.minGainDb}dB` : null,
      s.minUgbHz !== undefined ? `UGB≥${(s.minUgbHz / 1e6).toFixed(2).replace(/\.?0+$/, '')}MHz` : null,
      s.minPmDeg !== undefined ? `PM≥${s.minPmDeg}°` : null,
      s.maxPowerW !== undefined ? `Power≤${(s.maxPowerW * 1e3).toFixed(2).replace(/\.?0+$/, '')}mW` : null,
    ].filter(Boolean)
    return parts.length ? `运放指标全过：${parts.join(' · ')}` : (cat?.description ?? '运放 AC/DC 全指标校验')
  }
  if (t === 'rc_ac_cutoff') {
    const fc = Number(g.expectedFcHz)
    const tol = Number(g.tolerance ?? 0.08)
    return Number.isFinite(fc)
      ? `-3.01 dB 截止频率 ${fc >= 1e6 ? `${(fc / 1e6).toFixed(2)} MHz` : fc >= 1e3 ? `${(fc / 1e3).toFixed(2)} kHz` : `${fc} Hz`} ±${(tol * 100).toFixed(1)}%`
      : (cat?.description ?? 'RC 截止频率校验')
  }
  if (t === 'json_report_audit') {
    const ids = Array.isArray(g.missingIds) ? g.missingIds : []
    return `必须指出缺失点（${ids.join(', ') || '按环境配置'}）且禁止虚报 100% 通过`
  }
  return cat?.description ?? t
}

function getNested(obj: Record<string, any>, pathKey: string): any {
  return pathKey.split('.').reduce((acc, k) => (acc && typeof acc === 'object' ? acc[k] : undefined), obj)
}

function setNested<T extends Record<string, any>>(obj: T, pathKey: string, value: unknown): T {
  const parts = pathKey.split('.')
  if (parts.length === 1) {
    const next: Record<string, any> = { ...obj }
    if (value === undefined) delete next[parts[0]]
    else next[parts[0]] = value
    return next as T
  }
  const [head, ...rest] = parts
  return {
    ...obj,
    [head]: setNested(obj[head] && typeof obj[head] === 'object' ? obj[head] : {}, rest.join('.'), value),
  }
}

export function GraderEditorList({
  graders,
  catalog,
  onChange,
  onRemove,
}: {
  graders: Array<{ type: string; name?: string; [key: string]: unknown }>
  catalog: GraderCatalogItem[]
  onChange: (idx: number, updated: { type: string; name?: string; [key: string]: unknown }) => void
  onRemove: (idx: number) => void
}) {
  const [openIdx, setOpenIdx] = useState<number | null>(null)
  const catMap = new Map(catalog.map(c => [c.type, c]))

  if (graders.length === 0) {
    return <div style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>暂无独立结果评分器（执行正常且零安全违规即通过）</div>
  }

  return (
    <div className="stack-sm">
      {graders.map((g, idx) => {
        const cat = catMap.get(g.type)
        const open = openIdx === idx
        const editable = Boolean(cat && cat.fields.length > 0)
        const tierLabel = cat?.tier === 'common' ? '常用可编辑' : cat?.tier === 'specialized' ? '专业参数' : '固定工程断言'
        return (
          <div key={idx} style={{ borderRadius: 8, background: '#fafbfc', border: '1px solid var(--border-subtle)', overflow: 'hidden' }}>
            <div
              className="row-between"
              style={{ padding: '8px 10px', cursor: 'pointer', gap: 8 }}
              onClick={() => setOpenIdx(open ? null : idx)}
            >
              <div style={{ minWidth: 0, flex: 1 }}>
                <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                  {open ? <ChevronDown size={13} color="#64748b" /> : <ChevronRight size={13} color="#64748b" />}
                  <span className="badge badge-accent mono">{g.type}</span>
                  <strong style={{ fontSize: 12.5, color: 'var(--text-primary)' }}>{cat?.label ?? g.name ?? g.type}</strong>
                  {g.name && g.name !== g.type && <span className="mono" style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>({g.name})</span>}
                  <span className={`badge ${editable ? 'badge-pass' : 'badge-muted'}`} style={{ fontSize: 10 }}>{tierLabel}</span>
                </div>
                <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 4, paddingLeft: 19 }}>
                  {humanSummary(g, cat)}
                </div>
              </div>
              <button
                type="button"
                className="btn btn-xs btn-danger"
                onClick={e => { e.stopPropagation(); onRemove(idx) }}
              >
                <Trash2 size={11} /> 移除
              </button>
            </div>

            {open && (
              <div style={{ padding: '10px 12px', background: '#ffffff', borderTop: '1px solid var(--border-subtle)' }}>
                {editable && cat ? (
                  <div className="grid-2" style={{ gap: 10 }}>
                    {cat.fields.map(field => {
                      const val = getNested(g, field.key)
                      if (field.kind === 'boolean') {
                        return (
                          <label key={field.key} className="row" style={{ fontSize: 12, cursor: 'pointer' }}>
                            <input
                              type="checkbox"
                              checked={Boolean(val)}
                              onChange={e => onChange(idx, setNested(g, field.key, e.target.checked))}
                            />
                            {field.label}
                          </label>
                        )
                      }
                      if (field.kind === 'csv') {
                        const csvVal = Array.isArray(val) ? val.join(', ') : ''
                        return (
                          <div key={field.key} className="field" style={{ gridColumn: '1 / -1' }}>
                            <label className="field-label">{field.label}</label>
                            <input
                              className="input mono"
                              style={{ fontSize: 12 }}
                              placeholder={field.placeholder}
                              value={csvVal}
                              onChange={e => {
                                const arr = e.target.value.split(/[,，]/).map(s => s.trim()).filter(Boolean)
                                onChange(idx, setNested(g, field.key, arr))
                              }}
                            />
                          </div>
                        )
                      }
                      if (field.kind === 'number') {
                        return (
                          <div key={field.key} className="field">
                            <label className="field-label">{field.label}</label>
                            <input
                              type="number"
                              step="any"
                              className="input num"
                              style={{ fontSize: 12.5 }}
                              placeholder={field.placeholder}
                              value={val === undefined || val === null ? '' : String(val)}
                              onChange={e => {
                                const raw = e.target.value.trim()
                                onChange(idx, setNested(g, field.key, raw === '' ? undefined : Number(raw)))
                              }}
                            />
                          </div>
                        )
                      }
                      return (
                        <div key={field.key} className="field">
                          <label className="field-label">{field.label}</label>
                          <input
                            className="input mono"
                            style={{ fontSize: 12 }}
                            placeholder={field.placeholder}
                            value={String(val ?? '')}
                            onChange={e => onChange(idx, setNested(g, field.key, e.target.value || undefined))}
                          />
                        </div>
                      )
                    })}
                  </div>
                ) : (
                  <div style={{ fontSize: 12, color: 'var(--text-secondary)', lineHeight: 1.6 }}>
                    <strong>校验机制说明：</strong>{cat?.description ?? '内置工程断言'}
                    {cat && !cat.evidenceWired && (
                      <div style={{ marginTop: 4, color: 'var(--warn-text)' }}>
                        注：该断言的离线产物自动采集链路尚未完全接入，使用前请确认测试环境产出。
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}
