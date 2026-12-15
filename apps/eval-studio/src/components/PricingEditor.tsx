import React, { useEffect, useMemo, useState } from 'react'
import { Coins, Plus, RefreshCw, Save, Trash2 } from 'lucide-react'
import { resolveModelPricing } from '@pricing-core'
import { api, fmtDate } from '../api'
import type { PricingConfig, PricingRateRule, ResolvedModelPrice } from '../types'

const MATCH_BADGE: Record<string, { label: string; cls: string }> = {
  exact: { label: '精确键匹配', cls: 'badge-pass' },
  model: { label: '模型名匹配', cls: 'badge-pass' },
  prefix: { label: '前缀匹配', cls: 'badge-accent' },
  family: { label: '家族兜底', cls: 'badge-warn' },
}

const DEFAULT_NEW_RULE: PricingRateRule = {
  currency: 'CNY',
  input: 2.0,
  cacheRead: 0.2,
  cacheWrite: 2.0,
  output: 8.0,
  source: '',
}

const PRICE_TEXT_STYLE: React.CSSProperties = {
  fontSize: 14,
  fontWeight: 700,
  color: 'var(--text-primary)',
}

const PRICE_SUB_STYLE: React.CSSProperties = {
  fontSize: 12,
  fontWeight: 500,
  color: 'var(--text-secondary)',
}

const PRICE_INPUT_STYLE: React.CSSProperties = {
  padding: '6px 8px',
  fontSize: 14,
  fontWeight: 700,
  color: 'var(--text-primary)',
  textAlign: 'right',
}

function fmtUnitRate(val: number, sym: string): string {
  if (!Number.isFinite(val)) return '—'
  if (val === 0) return `${sym}0`
  if (val < 0.1) return `${sym}${val.toFixed(4).replace(/0+$/, '').replace(/\.$/, '')}`
  if (val < 10) return `${sym}${val.toFixed(3).replace(/0+$/, '').replace(/\.$/, '')}`
  return `${sym}${val.toFixed(2).replace(/0+$/, '').replace(/\.$/, '')}`
}

function NumericDraftInput({
  value,
  onCommit,
  min = 0,
  max = 100000,
  step = '0.01',
  style,
}: {
  value: number
  onCommit: (next: number) => void
  min?: number
  max?: number
  step?: string
  style?: React.CSSProperties
}) {
  const [text, setText] = useState(() => String(value))
  const [focused, setFocused] = useState(false)

  useEffect(() => {
    if (!focused) setText(String(value))
  }, [value, focused])

  const parsed = Number(text)
  const invalid = text.trim() === '' || !Number.isFinite(parsed) || parsed < min || parsed > max

  return (
    <input
      type="text"
      inputMode="decimal"
      className="input num"
      style={{
        ...PRICE_INPUT_STYLE,
        ...(invalid ? { borderColor: 'var(--fail-border)', background: 'var(--fail-bg)' } : {}),
        ...style,
      }}
      value={text}
      onFocus={() => setFocused(true)}
      onBlur={() => {
        setFocused(false)
        if (invalid) setText(String(value))
      }}
      onChange={e => {
        const nextText = e.target.value
        setText(nextText)
        const n = Number(nextText)
        if (nextText.trim() !== '' && Number.isFinite(n) && n >= min && n <= max) {
          onCommit(n)
        }
      }}
      data-step={step}
    />
  )
}

export function PricingEditor({
  notify,
  onSaved,
}: {
  notify: (msg: string, isError?: boolean) => void
  onSaved?: () => Promise<void> | void
}) {
  const [savedConfig, setSavedConfig] = useState<PricingConfig | null>(null)
  const [config, setConfig] = useState<PricingConfig | null>(null)
  const [discoveredModels, setDiscoveredModels] = useState<ResolvedModelPrice[]>([])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [dirty, setDirty] = useState(false)
  const [newModelKey, setNewModelKey] = useState('')
  const [newCurrency, setNewCurrency] = useState<'USD' | 'CNY'>('CNY')

  const load = async () => {
    setLoading(true)
    try {
      const res = await api.pricing()
      setSavedConfig(structuredClone(res.config))
      setConfig(res.config)
      setDiscoveredModels(res.resolvedModels ?? [])
      setDirty(false)
    } catch (err: any) {
      notify(`加载价目表失败：${err.message}`, true)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { void load() }, [])

  // Real-time client preview using the EXACT same shared eval-pricing-core matcher as backend!
  const liveResolvedModels = useMemo(() => {
    if (!config) return []
    return discoveredModels.map(m => {
      const liveResolved = resolveModelPricing(m.modelKey, config)
      const prevResolved = savedConfig ? resolveModelPricing(m.modelKey, savedConfig) : m.resolved
      const changed = JSON.stringify(liveResolved?.usdPerMillion) !== JSON.stringify(prevResolved?.usdPerMillion)
        || liveResolved?.matchedKey !== prevResolved?.matchedKey
        || liveResolved?.rule.currency !== prevResolved?.rule.currency
      return { ...m, resolved: liveResolved, changed }
    })
  }, [discoveredModels, config, savedConfig])

  const updateModelRule = (key: string, patch: Partial<PricingRateRule>) => {
    setConfig(prev => {
      if (!prev) return prev
      return {
        ...prev,
        models: {
          ...prev.models,
          [key]: { ...prev.models[key], ...patch },
        },
      }
    })
    setDirty(true)
  }

  const removeModelRule = (key: string) => {
    setConfig(prev => {
      if (!prev) return prev
      const next = { ...prev.models }
      delete next[key]
      return { ...prev, models: next }
    })
    setDirty(true)
  }

  const addModelRule = (key: string, seedRule?: PricingRateRule) => {
    const clean = key.trim()
    if (!clean || !config) return
    if (config.models[clean]) {
      notify(`模型 ${clean} 已在精确价目表中`, true)
      return
    }
    setConfig(prev => prev ? {
      ...prev,
      models: {
        ...prev.models,
        [clean]: seedRule ? { ...seedRule } : { ...DEFAULT_NEW_RULE, currency: newCurrency },
      },
    } : prev)
    setNewModelKey('')
    setDirty(true)
  }

  const updateFamilyRule = (family: string, patch: Partial<PricingRateRule>) => {
    setConfig(prev => {
      if (!prev) return prev
      return {
        ...prev,
        familyDefaults: {
          ...prev.familyDefaults,
          [family]: { ...prev.familyDefaults[family], ...patch },
        },
      }
    })
    setDirty(true)
  }

  const handleSave = async () => {
    if (!config) return
    setSaving(true)
    try {
      const res = await api.savePricing(config)
      setSavedConfig(structuredClone(res.config))
      setConfig(res.config)
      setDiscoveredModels(res.resolvedModels ?? [])
      setDirty(false)
      notify('模型价目表已保存！所有历史与新评测批次将立即按最新单价重算费用。')
      await onSaved?.()
    } catch (err: any) {
      notify(`保存失败：${err.message}`, true)
    } finally {
      setSaving(false)
    }
  }

  if (loading && !config) {
    return <div className="card"><div className="empty-state">加载模型价目表…</div></div>
  }
  if (!config) return null

  const modelKeys = Object.keys(config.models)
  const familyKeys = Object.keys(config.familyDefaults)

  return (
    <div className="stack">
      <div className="card">
        <div className="row-between" style={{ flexWrap: 'wrap', gap: 12 }}>
          <div>
            <h3 className="card-title"><Coins size={16} color="#2563eb" /> 模型级价目表与汇率配置</h3>
            <p className="card-subtitle">
              在下方任意修改单价或汇率时，上方「已发现模型生效单价预览」会<strong>立即实时联动更新</strong>；点击右上角保存后落盘到 <code className="inline-code">config/eval-pricing.json</code>，全站所有历史与新批次即刻按新价重算。
            </p>
          </div>
          <div className="row" style={{ gap: 8 }}>
            {dirty && <span className="badge badge-warn">未保存预览</span>}
            <button type="button" className="btn btn-sm" onClick={() => void load()} disabled={loading || saving}>
              <RefreshCw size={13} /> 刷新
            </button>
            <button type="button" className="btn btn-sm btn-primary" onClick={() => void handleSave()} disabled={saving || !dirty}>
              <Save size={13} /> {saving ? '保存中…' : dirty ? '保存并立即生效' : '已同步'}
            </button>
          </div>
        </div>

        <div className="grid-3" style={{ marginTop: 14, gap: 12 }}>
          <div className="field">
            <label className="field-label">美元兑人民币汇率 (1 USD → CNY)</label>
            <NumericDraftInput
              value={config.usdToCny}
              min={0.1}
              max={100}
              step="0.05"
              onCommit={n => { setConfig({ ...config, usdToCny: n }); setDirty(true) }}
            />
            <span style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>用于全站 USD / CNY 双币种换算与帕累托横轴统一对齐</span>
          </div>
          <div className="field">
            <label className="field-label">默认工程师等待折算 (¥ / 分钟)</label>
            <NumericDraftInput
              value={config.engineerWaitRateCnyPerMin}
              min={0}
              max={1000}
              step="0.1"
              onCommit={n => { setConfig({ ...config, engineerWaitRateCnyPerMin: n }); setDirty(true) }}
            />
            <span style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
              折合约 ${(config.engineerWaitRateCnyPerMin / (config.usdToCny || 7.2)).toFixed(3)}/分（榜单页也可临时微调）
            </span>
          </div>
          <div className="field">
            <label className="field-label">上次保存时间</label>
            <div style={{ padding: '8px 10px', borderRadius: 7, background: 'var(--bg-subtle)', fontSize: 13.5, fontWeight: 600, color: 'var(--text-primary)' }}>
              {config.updatedAt ? fmtDate(config.updatedAt) : '默认内置配置'}
            </div>
            <span style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>匹配优先级：完整键名 &gt; 裸模型名 &gt; 前缀 &gt; 家族兜底</span>
          </div>
        </div>
      </div>

      {liveResolvedModels.length > 0 && (
        <div className="card">
          <div className="row-between" style={{ marginBottom: 10, flexWrap: 'wrap', gap: 8 }}>
            <div>
              <h3 className="card-title">当前环境已发现模型 — 实时生效单价预览 ({liveResolvedModels.length})</h3>
              <p className="card-subtitle">下表修改单价或汇率后，这里立即按同源匹配引擎刷新双币种折合价</p>
            </div>
            {dirty && <span className="badge badge-warn">以下含未保存实时预览，点顶部「保存」后对全站生效</span>}
          </div>
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>模型标识 (modelKey)</th>
                  <th>命中来源</th>
                  <th className="text-right">新输入 /M</th>
                  <th className="text-right">缓存读 /M</th>
                  <th className="text-right">缓存写 /M</th>
                  <th className="text-right">输出 /M</th>
                  <th className="text-right">操作</th>
                </tr>
              </thead>
              <tbody>
                {liveResolvedModels.map(m => {
                  const res = m.resolved
                  const badge = res ? (MATCH_BADGE[res.matchType] ?? { label: res.matchType, cls: 'badge-muted' }) : { label: '未匹配', cls: 'badge-fail' }
                  const alreadyExact = Boolean(config.models[m.modelKey])
                  return (
                    <tr key={m.modelKey} style={m.changed ? { background: 'rgba(245, 158, 11, 0.08)' } : undefined}>
                      <td>
                        <div className="mono" style={{ fontWeight: 700, fontSize: 13, color: 'var(--text-primary)' }}>{m.modelKey}</div>
                        {m.name && m.name !== m.id && <div style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>{m.name}</div>}
                      </td>
                      <td>
                        <span className={`badge ${badge.cls}`}>{badge.label}</span>
                        {m.changed && <span className="badge badge-warn" style={{ marginLeft: 4 }}>已修改</span>}
                        {res && <div className="mono" style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 2 }}>{res.matchedKey}</div>}
                      </td>
                      {(['input', 'cacheRead', 'cacheWrite', 'output'] as const).map(bucket => {
                        if (!res) return <td key={bucket} className="text-right" style={PRICE_SUB_STYLE}>—</td>
                        const isCny = res.rule.currency === 'CNY'
                        const primaryVal = isCny ? res.cnyPerMillion[bucket] : res.usdPerMillion[bucket]
                        const secondaryVal = isCny ? res.usdPerMillion[bucket] : res.cnyPerMillion[bucket]
                        return (
                          <td key={bucket} className="text-right num">
                            <div style={{ ...PRICE_TEXT_STYLE, ...(bucket === 'cacheRead' ? { color: 'var(--pass-text)' } : {}) }}>
                              {fmtUnitRate(primaryVal, isCny ? '¥' : '$')}
                            </div>
                            <div style={PRICE_SUB_STYLE}>
                              {fmtUnitRate(secondaryVal, isCny ? '$' : '¥')}
                            </div>
                          </td>
                        )
                      })}
                      <td className="text-right">
                        {alreadyExact ? (
                          <span className="badge badge-pass" style={{ fontSize: 11 }}>已独立定价</span>
                        ) : (
                          <button
                            type="button"
                            className="btn btn-xs"
                            onClick={() => addModelRule(m.modelKey, res?.rule ?? DEFAULT_NEW_RULE)}
                          >
                            <Plus size={11} /> 单独定价
                          </button>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <div className="card">
        <div className="row-between" style={{ marginBottom: 12, flexWrap: 'wrap', gap: 10 }}>
          <div>
            <h3 className="card-title">模型级精确价目表（每百万 Token）</h3>
            <p className="card-subtitle">支持按完整 provider/model（如 <code className="inline-code">novosense-fasthub-chat/deepseek/deepseek-v4.1-flash</code>）或裸模型名分别定价</p>
          </div>
          <div className="row" style={{ gap: 6 }}>
            <input
              className="input mono"
              style={{ width: 290, fontSize: 13 }}
              placeholder="输入模型标识，例如 novosense-fasthub-chat/..."
              value={newModelKey}
              onChange={e => setNewModelKey(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') addModelRule(newModelKey) }}
            />
            <select
              className="select"
              style={{ width: 92, fontSize: 13, fontWeight: 600 }}
              value={newCurrency}
              onChange={e => setNewCurrency(e.target.value as 'USD' | 'CNY')}
            >
              <option value="CNY">¥ CNY</option>
              <option value="USD">$ USD</option>
            </select>
            <button type="button" className="btn btn-sm btn-primary" disabled={!newModelKey.trim()} onClick={() => addModelRule(newModelKey)}>
              <Plus size={13} /> 添加模型
            </button>
          </div>
        </div>

        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th style={{ minWidth: 210 }}>模型标识</th>
                <th style={{ width: 94 }}>币种</th>
                <th className="text-right" style={{ width: 106 }}>新输入 /M</th>
                <th className="text-right" style={{ width: 106 }}>缓存读 /M</th>
                <th className="text-right" style={{ width: 106 }}>缓存写 /M</th>
                <th className="text-right" style={{ width: 106 }}>输出 /M</th>
                <th style={{ minWidth: 150 }}>备注 / 渠道</th>
                <th style={{ width: 48 }}></th>
              </tr>
            </thead>
            <tbody>
              {modelKeys.map(key => {
                const rule = config.models[key]
                return (
                  <tr key={key}>
                    <td className="mono" style={{ fontSize: 13, fontWeight: 700, color: 'var(--text-primary)' }}>{key}</td>
                    <td>
                      <select
                        className="select"
                        style={{ padding: '6px 7px', fontSize: 13, fontWeight: 600, color: 'var(--text-primary)' }}
                        value={rule.currency}
                        onChange={e => updateModelRule(key, { currency: e.target.value as 'USD' | 'CNY' })}
                      >
                        <option value="USD">$ USD</option>
                        <option value="CNY">¥ CNY</option>
                      </select>
                    </td>
                    {(['input', 'cacheRead', 'cacheWrite', 'output'] as const).map(field => (
                      <td key={field}>
                        <NumericDraftInput
                          value={rule[field]}
                          onCommit={n => updateModelRule(key, { [field]: n })}
                        />
                      </td>
                    ))}
                    <td>
                      <input
                        className="input"
                        style={{ padding: '6px 8px', fontSize: 13, color: 'var(--text-primary)' }}
                        placeholder="如 FastHub 实价"
                        value={rule.source ?? ''}
                        onChange={e => updateModelRule(key, { source: e.target.value })}
                      />
                    </td>
                    <td className="text-right">
                      <button type="button" className="btn btn-xs btn-danger" title="删除此模型规则" onClick={() => removeModelRule(key)}>
                        <Trash2 size={13} />
                      </button>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </div>

      <div className="card">
        <div className="card-header" style={{ marginBottom: 10 }}>
          <div>
            <h3 className="card-title">家族默认兜底价目表（每百万 Token）</h3>
            <p className="card-subtitle">当某个新模型尚未录入上方精确表时，自动按家族关键词匹配这里的兜底单价</p>
          </div>
        </div>
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th style={{ width: 140 }}>模型家族</th>
                <th style={{ width: 94 }}>币种</th>
                <th className="text-right" style={{ width: 108 }}>新输入 /M</th>
                <th className="text-right" style={{ width: 108 }}>缓存读 /M</th>
                <th className="text-right" style={{ width: 108 }}>缓存写 /M</th>
                <th className="text-right" style={{ width: 108 }}>输出 /M</th>
                <th>说明</th>
              </tr>
            </thead>
            <tbody>
              {familyKeys.map(family => {
                const rule = config.familyDefaults[family]
                return (
                  <tr key={family}>
                    <td className="mono" style={{ fontSize: 13.5, fontWeight: 700, color: 'var(--text-primary)' }}>{family}</td>
                    <td>
                      <select
                        className="select"
                        style={{ padding: '6px 7px', fontSize: 13, fontWeight: 600, color: 'var(--text-primary)' }}
                        value={rule.currency}
                        onChange={e => updateFamilyRule(family, { currency: e.target.value as 'USD' | 'CNY' })}
                      >
                        <option value="USD">$ USD</option>
                        <option value="CNY">¥ CNY</option>
                      </select>
                    </td>
                    {(['input', 'cacheRead', 'cacheWrite', 'output'] as const).map(field => (
                      <td key={field}>
                        <NumericDraftInput
                          value={rule[field]}
                          onCommit={n => updateFamilyRule(family, { [field]: n })}
                        />
                      </td>
                    ))}
                    <td>
                      <input
                        className="input"
                        style={{ padding: '6px 8px', fontSize: 13, color: 'var(--text-primary)' }}
                        value={rule.source ?? ''}
                        onChange={e => updateFamilyRule(family, { source: e.target.value })}
                      />
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  )
}
