import React, { memo, useEffect, useMemo, useState } from 'react'
import { CheckSquare, ChevronDown, ChevronRight, Eye, Play, Plus, RotateCcw, Search, Sliders, Square } from 'lucide-react'
import { api, suiteShortLabel } from '../api'
import type { BankMeta, CaseBank, CaseItem, LaunchPrefill, MetricsSpec, ModelOption } from '../types'
import { ContextPanoramaModal, type ContextPreviewRequest } from '../components/ContextPanoramaModal'

const CORE_MODE_KEYS = ['ab', 'with-skill', 'without-skill', 'custom'] as const

const DEFAULT_SKILLS = [
  { id: 'ns-spectre-run', label: 'Spectre 仿真技能 (ns-spectre-run)', description: '网表生成、器件参数核验、Spectre/集群仿真与目录留痕规范' },
  { id: 'ns-virtuoso-gui', label: 'Virtuoso 画图与查库技能 (ns-virtuoso-gui)', description: '原理图/Maestro 实机操作、SKILL 检索、多会话管理与防误操作规范' },
  { id: 'ns-analog-canvas', label: '模拟电路画布技能 (ns-analog-canvas)', description: '离线 Analog Canvas 批量绘图、多画布并行、子助手协作与防覆盖规范' },
]

function pickDefaultModel(models: ModelOption[]): ModelOption | null {
  if (!models.length) return null
  return (
    models.find(m => /v4\.1[-_]?flash/i.test(m.modelKey) || /v4\.1[-_]?flash/i.test(m.name ?? ''))
    ?? models.find(m => /flash/i.test(m.modelKey) || /flash/i.test(m.name ?? ''))
    ?? models[0]
  )
}

const CaseCheckboxItem = memo(function CaseCheckboxItem({
  item,
  checked,
  onToggle,
  onInspect,
}: {
  item: CaseItem
  checked: boolean
  onToggle: (id: string) => void
  onInspect?: (item: CaseItem) => void
}) {
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'stretch',
        borderRadius: 8,
        border: `1px solid ${checked ? 'var(--accent)' : 'var(--border-subtle)'}`,
        background: checked ? '#f8faff' : 'var(--bg-surface)',
        transition: 'border-color 0.12s, background 0.12s',
        overflow: 'hidden',
      }}
    >
      <button
        type="button"
        onClick={() => onToggle(item.id)}
        title={`${item.title} (${item.id})`}
        style={{
          display: 'flex',
          alignItems: 'flex-start',
          gap: 9,
          textAlign: 'left',
          padding: '9px 8px 9px 11px',
          border: 'none',
          background: 'transparent',
          cursor: 'pointer',
          flex: 1,
          minWidth: 0,
        }}
      >
        <span style={{ marginTop: 2, color: checked ? 'var(--accent)' : 'var(--text-quaternary)', flexShrink: 0 }}>
          {checked ? <CheckSquare size={15} /> : <Square size={15} />}
        </span>
        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-primary)', lineHeight: 1.35, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {item.title || item.id}
          </div>
          <div className="row-between" style={{ gap: 6, marginTop: 3 }}>
            <span className="mono" style={{ fontSize: 10.5, color: 'var(--text-quaternary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {item.id}
            </span>
            <span className="badge badge-muted" style={{ fontSize: 10, flexShrink: 0 }}>
              {suiteShortLabel(item.suite)} · {item.tier ?? 'T2'}
            </span>
          </div>
        </div>
      </button>
      {onInspect && (
        <button
          type="button"
          title="查看此题目的上下文、环境目录树与判分标准（三维全景）"
          onClick={e => { e.stopPropagation(); onInspect(item) }}
          style={{
            border: 'none',
            borderLeft: '1px solid var(--border-subtle)',
            background: 'transparent',
            color: 'var(--text-tertiary)',
            padding: '0 8px',
            cursor: 'pointer',
            display: 'flex',
            alignItems: 'center',
            flexShrink: 0,
          }}
        >
          <Eye size={13} />
        </button>
      )}
    </div>
  )
})

export function LaunchPage({
  banks,
  models,
  metricsSpec,
  caseBankCache,
  onLoadBank,
  prefill,
  onClearPrefill,
  onLaunched,
  notify,
}: {
  banks: BankMeta[]
  models: ModelOption[]
  metricsSpec: MetricsSpec | null
  caseBankCache: Record<string, CaseBank>
  onLoadBank: (bankId: string) => Promise<CaseBank | null>
  prefill: LaunchPrefill | null
  onClearPrefill: () => void
  onLaunched: (runId: string) => void
  notify: (msg: string, isError?: boolean) => void
}) {
  const [bankId, setBankId] = useState(prefill?.bankId || 'default')
  const [mode, setMode] = useState(() => {
    const init = prefill?.mode || 'ab'
    return (CORE_MODE_KEYS as readonly string[]).includes(init) ? init : 'ab'
  })
  const [repeats, setRepeats] = useState(prefill?.repeats ?? 1)
  const [concurrency, setConcurrency] = useState<1 | 2 | 4>(1)
  const [panoramaReq, setPanoramaReq] = useState<ContextPreviewRequest | null>(null)
  const [pdk, setPdk] = useState(prefill?.pdk || 'smic18mmrf')
  const [dryRun, setDryRun] = useState(false)
  const [customModel, setCustomModel] = useState('')
  const [search, setSearch] = useState('')
  const [catFilter, setCatFilter] = useState('all')
  const [collapsedCats, setCollapsedCats] = useState<Set<string>>(() => new Set())
  const [submitting, setSubmitting] = useState(false)

  // Custom mode configuration
  const skillOptions = metricsSpec?.skills ?? DEFAULT_SKILLS
  const toolGroups = metricsSpec?.toolGroups ?? []
  const allToolIds = useMemo(() => toolGroups.flatMap(g => g.tools.map(t => t.id)), [toolGroups])

  const [customSkills, setCustomSkills] = useState<Set<string>>(() => {
    if (prefill?.customConfig?.skills) return new Set(prefill.customConfig.skills)
    return new Set(DEFAULT_SKILLS.map(s => s.id))
  })
  const [restrictTools, setRestrictTools] = useState<boolean>(() => Array.isArray(prefill?.customConfig?.tools))
  const [customTools, setCustomTools] = useState<Set<string>>(() => {
    if (Array.isArray(prefill?.customConfig?.tools)) return new Set(prefill.customConfig.tools)
    return new Set()
  })
  const [customFixture, setCustomFixture] = useState<string>(() => prefill?.customConfig?.fixture || 'default')

  useEffect(() => {
    if (restrictTools && customTools.size === 0 && allToolIds.length > 0 && !Array.isArray(prefill?.customConfig?.tools)) {
      setCustomTools(new Set(allToolIds))
    }
  }, [restrictTools, allToolIds])

  const [selectedModels, setSelectedModels] = useState<Map<string, 'frontier' | 'lightweight'>>(() => {
    const map = new Map<string, 'frontier' | 'lightweight'>()
    if (prefill?.models?.length) {
      for (const m of prefill.models) map.set(m.modelKey, m.tier)
    } else {
      const def = pickDefaultModel(models)
      if (def) map.set(def.modelKey, def.tier)
    }
    return map
  })
  const [selectedCases, setSelectedCases] = useState<Set<string>>(() => new Set(prefill?.caseIds ?? []))
  const [bankLoading, setBankLoading] = useState(false)

  const currentBank = caseBankCache[bankId] ?? null
  const enabledCases = useMemo(() => (currentBank?.cases ?? []).filter(c => c.enabled), [currentBank])
  const categories = currentBank?.categories ?? []

  useEffect(() => {
    if (caseBankCache[bankId]) return
    let cancelled = false
    setBankLoading(true)
    onLoadBank(bankId).finally(() => { if (!cancelled) setBankLoading(false) })
    return () => { cancelled = true }
  }, [bankId, caseBankCache, onLoadBank])

  // Apply prefill only when explicitly triggered (Clone / Try Case)
  useEffect(() => {
    if (!prefill) return
    if (prefill.bankId) setBankId(prefill.bankId)
    if (prefill.mode && (CORE_MODE_KEYS as readonly string[]).includes(prefill.mode)) setMode(prefill.mode)
    if (prefill.repeats) setRepeats(prefill.repeats)
    if (prefill.pdk) setPdk(prefill.pdk)
    if (prefill.caseIds?.length) setSelectedCases(new Set(prefill.caseIds))
    if (prefill.models?.length) {
      const m = new Map<string, 'frontier' | 'lightweight'>()
      for (const item of prefill.models) m.set(item.modelKey, item.tier)
      setSelectedModels(m)
    }
    if (prefill.customConfig) {
      if (Array.isArray(prefill.customConfig.skills)) setCustomSkills(new Set(prefill.customConfig.skills))
      if (Array.isArray(prefill.customConfig.tools)) {
        setRestrictTools(true)
        setCustomTools(new Set(prefill.customConfig.tools))
      } else {
        setRestrictTools(false)
      }
      setCustomFixture(prefill.customConfig.fixture || 'default')
    }
  }, [prefill])

  // Default case selection when bank first loads
  useEffect(() => {
    if (!enabledCases.length) return
    const valid = new Set(enabledCases.map(c => c.id))
    setSelectedCases(prev => {
      const kept = [...prev].filter(id => valid.has(id))
      if (kept.length > 0) return prev
      const fast = enabledCases.filter(c => c.suite === 'fast').map(c => c.id)
      return new Set(fast.length ? fast : enabledCases.map(c => c.id))
    })
  }, [enabledCases])

  // Default model -> v4.1-flash once models finish loading
  useEffect(() => {
    if (selectedModels.size === 0 && models.length) {
      const def = pickDefaultModel(models)
      if (def) setSelectedModels(new Map([[def.modelKey, def.tier]]))
    }
  }, [models, selectedModels.size])

  const visibleModes = useMemo(() => {
    const all = metricsSpec?.modes ?? []
    const byKey = new Map(all.map(m => [m.key, m]))
    return CORE_MODE_KEYS.map(k => byKey.get(k)).filter((m): m is NonNullable<typeof m> => Boolean(m))
  }, [metricsSpec])

  const groupedCases = useMemo(() => {
    const q = search.trim().toLowerCase()
    const filtered = enabledCases.filter(c => {
      if (catFilter !== 'all' && c.category !== catFilter) return false
      if (!q) return true
      return c.id.toLowerCase().includes(q) || c.title.toLowerCase().includes(q) || c.description.toLowerCase().includes(q)
    })
    const byCat = new Map<string, CaseItem[]>()
    for (const c of filtered) {
      const arr = byCat.get(c.category) ?? []
      arr.push(c)
      byCat.set(c.category, arr)
    }
    const ordered: Array<{ id: string; name: string; items: CaseItem[] }> = []
    for (const cat of categories) {
      const items = byCat.get(cat.id)
      if (items?.length) ordered.push({ id: cat.id, name: cat.name, items })
      byCat.delete(cat.id)
    }
    for (const [id, items] of byCat.entries()) {
      ordered.push({ id, name: id, items })
    }
    return ordered
  }, [enabledCases, categories, search, catFilter])

  const validSelectedCaseIds = useMemo(() => {
    const valid = new Set(enabledCases.map(c => c.id))
    return [...selectedCases].filter(id => valid.has(id))
  }, [selectedCases, enabledCases])

  const modeSpec = visibleModes.find(m => m.key === mode)
  const variantCount = modeSpec?.variants.length ?? 1
  const totalJobs = validSelectedCaseIds.length * selectedModels.size * repeats * variantCount

  const toggleCase = (id: string) => {
    setSelectedCases(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const toggleCategoryCases = (items: CaseItem[]) => {
    setSelectedCases(prev => {
      const next = new Set(prev)
      const allSelected = items.every(i => next.has(i.id))
      for (const i of items) {
        if (allSelected) next.delete(i.id)
        else next.add(i.id)
      }
      return next
    })
  }

  const toggleCollapseCat = (catId: string) => {
    setCollapsedCats(prev => {
      const next = new Set(prev)
      if (next.has(catId)) next.delete(catId)
      else next.add(catId)
      return next
    })
  }

  const toggleModel = (m: { modelKey: string; tier: 'frontier' | 'lightweight' }) => {
    setSelectedModels(prev => {
      const next = new Map(prev)
      if (next.has(m.modelKey)) next.delete(m.modelKey)
      else next.set(m.modelKey, m.tier)
      return next
    })
  }

  const toggleCustomSkill = (id: string) => {
    setCustomSkills(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const toggleCustomTool = (id: string) => {
    setCustomTools(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const toggleToolGroup = (ids: string[]) => {
    setCustomTools(prev => {
      const next = new Set(prev)
      const allOn = ids.every(id => next.has(id))
      for (const id of ids) {
        if (allOn) next.delete(id)
        else next.add(id)
      }
      return next
    })
  }

  const addCustomModel = () => {
    const key = customModel.trim()
    if (!key || !key.includes('/')) {
      notify('请输入完整的 provider/model，例如 deepseek/deepseek-v4.1-flash', true)
      return
    }
    setSelectedModels(prev => new Map(prev).set(key, /flash|mini|lite/i.test(key) ? 'lightweight' : 'frontier'))
    setCustomModel('')
  }

  const submit = async () => {
    if (!validSelectedCaseIds.length || !selectedModels.size) return
    setSubmitting(true)
    try {
      const res = await api.startRun({
        bank: bankId,
        mode,
        caseIds: validSelectedCaseIds,
        models: [...selectedModels.entries()].map(([modelKey, tier]) => ({ modelKey, tier })),
        repeats,
        concurrency,
        pdk,
        dryRun,
        ...(mode === 'custom' ? {
          customSkills: [...customSkills],
          customTools: restrictTools ? [...customTools] : null,
          customFixture: customFixture !== 'default' ? customFixture : null,
        } : {}),
      })
      onClearPrefill()
      notify('测评任务已启动')
      onLaunched(res.runId)
    } catch (err: any) {
      notify(err.message, true)
    } finally {
      setSubmitting(false)
    }
  }

  const fixtureOptions = metricsSpec?.fixtures ?? []

  return (
    <div className="stack">
      <h1 className="hero-title" style={{ marginTop: 0 }}>发起新测评</h1>

      {prefill?.sourceLabel && (
        <div className="diag-banner warn" style={{ padding: '10px 14px' }}>
          <span style={{ fontSize: 12.5 }}>已自动预填配置：<strong>{prefill.sourceLabel}</strong></span>
          <button type="button" className="btn btn-xs btn-ghost" onClick={onClearPrefill}>
            <RotateCcw size={12} /> 清除提示
          </button>
        </div>
      )}

      <div className="launch-layout">
        {/* Left Configuration Flow */}
        <div className="stack">
          {/* Row 1: Test Mode & Models Side-by-Side */}
          <div className="grid-2" style={{ alignItems: 'stretch' }}>
            {/* 1. Test Mode (4 core modes in clean 2x2) */}
            <div className="card" style={{ display: 'flex', flexDirection: 'column' }}>
              <div className="card-header" style={{ marginBottom: 10 }}>
                <h3 className="card-title">1. 选择测试模式</h3>
                <button
                  type="button"
                  className="btn btn-xs"
                  onClick={() => setPanoramaReq({
                    bank: bankId,
                    caseId: validSelectedCaseIds[0] ?? null,
                    mode,
                    pdk,
                    customSkills: mode === 'custom' ? [...customSkills] : null,
                    customTools: mode === 'custom' && restrictTools ? [...customTools] : null,
                    customFixture: mode === 'custom' && customFixture !== 'default' ? customFixture : null,
                    initialTab: 'mode',
                  })}
                >
                  查看上下文 / 环境 / 判分详情
                </button>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 8, flex: 1 }}>
                {visibleModes.map(m => (
                  <button
                    key={m.key}
                    type="button"
                    className={`mode-card ${mode === m.key ? 'active' : ''}`}
                    onClick={() => setMode(m.key)}
                  >
                    <div className="row-between" style={{ gap: 4 }}>
                      <strong style={{ fontSize: 12.5, color: 'var(--text-primary)' }}>{m.label}</strong>
                      <span className="badge badge-muted" style={{ fontSize: 10 }}>{m.variants.length} 组</span>
                    </div>
                    <div style={{ fontSize: 11.5, color: 'var(--text-tertiary)', marginTop: 5, lineHeight: 1.45 }}>
                      {m.description}
                    </div>
                  </button>
                ))}
              </div>
            </div>

            {/* 2. Models */}
            <div className="card" style={{ display: 'flex', flexDirection: 'column', justifyContent: 'space-between', gap: 12 }}>
              <div>
                <div className="card-header" style={{ marginBottom: 10 }}>
                  <h3 className="card-title">2. 选择被测模型（已选 {selectedModels.size} 个）</h3>
                </div>
                <div className="row" style={{ gap: 7 }}>
                  {models.map(m => {
                    const active = selectedModels.has(m.modelKey)
                    return (
                      <button key={m.modelKey} type="button" className={`chip-btn ${active ? 'active' : ''}`} onClick={() => toggleModel(m)}>
                        {m.name || m.modelKey}
                      </button>
                    )
                  })}
                </div>
              </div>
              <div className="row" style={{ gap: 8, paddingTop: 10, borderTop: '1px solid var(--border-subtle)' }}>
                <input
                  className="input mono"
                  style={{ flex: 1, minWidth: 160 }}
                  placeholder="手动添加 provider/model"
                  value={customModel}
                  onChange={e => setCustomModel(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Enter') addCustomModel() }}
                />
                <button type="button" className="btn btn-sm" onClick={addCustomModel}><Plus size={13} /> 添加</button>
              </div>
            </div>
          </div>

          {/* Custom Mode Expanded Panel */}
          {mode === 'custom' && (
            <div className="card stack" style={{ background: '#f8fafc', borderColor: 'var(--accent-border)' }}>
              <div className="row" style={{ gap: 6 }}>
                <Sliders size={15} color="#2563eb" />
                <strong style={{ fontSize: 13.5, color: 'var(--text-primary)' }}>自定义组合设置</strong>
              </div>

              {/* Skills */}
              <div className="field">
                <div className="row-between">
                  <label className="field-label">加载哪些技能（已选 {customSkills.size} / {skillOptions.length}，全不选即不带技能）</label>
                  <div className="row" style={{ gap: 6 }}>
                    <button type="button" className="btn btn-xs btn-ghost" onClick={() => setCustomSkills(new Set(skillOptions.map(s => s.id)))}>全选</button>
                    <button type="button" className="btn btn-xs btn-ghost" onClick={() => setCustomSkills(new Set())}>清空</button>
                  </div>
                </div>
                <div className="grid-2" style={{ gap: 8 }}>
                  {skillOptions.map(sk => {
                    const on = customSkills.has(sk.id)
                    return (
                      <button
                        key={sk.id}
                        type="button"
                        onClick={() => toggleCustomSkill(sk.id)}
                        style={{
                          textAlign: 'left',
                          padding: '9px 11px',
                          borderRadius: 8,
                          border: `1px solid ${on ? 'var(--accent)' : 'var(--border-subtle)'}`,
                          background: on ? '#eef2ff' : '#fff',
                          cursor: 'pointer',
                        }}
                      >
                        <div className="row" style={{ gap: 6 }}>
                          <span style={{ color: on ? 'var(--accent)' : 'var(--text-quaternary)' }}>
                            {on ? <CheckSquare size={14} /> : <Square size={14} />}
                          </span>
                          <strong style={{ fontSize: 12.5, color: 'var(--text-primary)' }}>{sk.label}</strong>
                        </div>
                        <div style={{ fontSize: 11.5, color: 'var(--text-tertiary)', marginTop: 3, paddingLeft: 20 }}>
                          {sk.description}
                        </div>
                      </button>
                    )
                  })}
                </div>
              </div>

              {/* Tools */}
              <div className="field">
                <div className="row-between">
                  <label className="field-label">开放哪些工具（Tool）</label>
                  <div className="row" style={{ gap: 6 }}>
                    <button
                      type="button"
                      className={`chip-btn ${!restrictTools ? 'active' : ''}`}
                      style={{ padding: '3px 10px', fontSize: 12 }}
                      onClick={() => setRestrictTools(false)}
                    >
                      全部默认工具
                    </button>
                    <button
                      type="button"
                      className={`chip-btn ${restrictTools ? 'active' : ''}`}
                      style={{ padding: '3px 10px', fontSize: 12 }}
                      onClick={() => {
                        setRestrictTools(true)
                        if (customTools.size === 0 && allToolIds.length) setCustomTools(new Set(allToolIds))
                      }}
                    >
                      按需勾选 ({restrictTools ? customTools.size : allToolIds.length})
                    </button>
                  </div>
                </div>
                {restrictTools && (
                  <div className="stack-sm" style={{ marginTop: 4 }}>
                    {toolGroups.map(grp => {
                      const ids = grp.tools.map(t => t.id)
                      const selectedInGroup = ids.filter(id => customTools.has(id)).length
                      return (
                        <div key={grp.group} style={{ padding: '9px 11px', borderRadius: 8, background: '#fff', border: '1px solid var(--border-subtle)' }}>
                          <div className="row-between" style={{ marginBottom: 6 }}>
                            <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)' }}>
                              {grp.group} ({selectedInGroup}/{ids.length})
                            </span>
                            <button type="button" className="btn btn-xs btn-ghost" onClick={() => toggleToolGroup(ids)}>
                              {selectedInGroup === ids.length ? '本组取消' : '本组全选'}
                            </button>
                          </div>
                          <div className="row" style={{ gap: 6 }}>
                            {grp.tools.map(t => {
                              const on = customTools.has(t.id)
                              return (
                                <button
                                  key={t.id}
                                  type="button"
                                  title={t.description}
                                  className={`chip-btn ${on ? 'active' : ''}`}
                                  style={{ padding: '4px 9px', fontSize: 11.5 }}
                                  onClick={() => toggleCustomTool(t.id)}
                                >
                                  {t.label}
                                </button>
                              )
                            })}
                          </div>
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>

              {/* Sandbox & PDK */}
              <div className="grid-2" style={{ gap: 10 }}>
                <div className="field">
                  <label className="field-label">运行沙箱环境</label>
                  <select className="select" value={customFixture} onChange={e => setCustomFixture(e.target.value)}>
                    <option value="default">按每道题默认环境（推荐）</option>
                    {fixtureOptions.map(f => (
                      <option key={f.type} value={f.type}>
                        {f.type} — {f.description}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="field">
                  <label className="field-label">工艺 PDK 环境</label>
                  <select className="select" value={pdk} onChange={e => setPdk(e.target.value)}>
                    <option value="smic18mmrf">smic18mmrf — 中芯 180nm RF</option>
                    <option value="tsmcN65">tsmcN65 — 台积电 65nm</option>
                  </select>
                </div>
              </div>
            </div>
          )}

          {/* 3. Case Bank & Category-Grouped Selection */}
          <div className="card">
            <div className="card-header" style={{ marginBottom: 12 }}>
              <h3 className="card-title">3. 选择测试题目（已选 {validSelectedCaseIds.length} / {enabledCases.length} 题）</h3>
              <div className="row" style={{ gap: 8 }}>
                <select className="select" style={{ width: 215 }} value={bankId} onChange={e => { setBankId(e.target.value); setCatFilter('all') }}>
                  {banks.map(b => <option key={b.id} value={b.id}>{b.name} ({b.caseCount}题)</option>)}
                </select>
                <div style={{ position: 'relative' }}>
                  <Search size={13} style={{ position: 'absolute', left: 9, top: 8, color: 'var(--text-quaternary)' }} />
                  <input className="input" style={{ paddingLeft: 28, width: 175, paddingTop: 5, paddingBottom: 5, fontSize: 12 }} placeholder="搜题目名称或编号…" value={search} onChange={e => setSearch(e.target.value)} />
                </div>
              </div>
            </div>

            {/* Category filter pills (exact match with Case Bank categories) + bulk actions */}
            <div className="row-between" style={{ marginBottom: 12, gap: 8 }}>
              <div className="row" style={{ gap: 6 }}>
                <button type="button" className={`chip-btn ${catFilter === 'all' ? 'active' : ''}`} style={{ padding: '4px 10px', fontSize: 12 }} onClick={() => setCatFilter('all')}>
                  全部分类 ({enabledCases.length})
                </button>
                {categories.map(cat => {
                  const cnt = enabledCases.filter(c => c.category === cat.id).length
                  if (!cnt) return null
                  return (
                    <button
                      key={cat.id}
                      type="button"
                      className={`chip-btn ${catFilter === cat.id ? 'active' : ''}`}
                      style={{ padding: '4px 10px', fontSize: 12 }}
                      onClick={() => setCatFilter(cat.id)}
                    >
                      {cat.name} ({cnt})
                    </button>
                  )
                })}
              </div>
              <div className="row" style={{ gap: 6 }}>
                <button type="button" className="btn btn-xs" onClick={() => setSelectedCases(new Set(enabledCases.map(c => c.id)))}>全选</button>
                <button type="button" className="btn btn-xs btn-ghost" onClick={() => setSelectedCases(new Set())}>清空</button>
              </div>
            </div>

            {bankLoading && !currentBank ? (
              <div className="empty-state" style={{ padding: 28 }}>加载题库中…</div>
            ) : groupedCases.length === 0 ? (
              <div className="empty-state" style={{ padding: 28 }}>没有匹配的题目</div>
            ) : (
              <div className="stack-sm">
                {groupedCases.map(group => {
                  const collapsed = collapsedCats.has(group.id)
                  const selInGroup = group.items.filter(i => selectedCases.has(i.id)).length
                  return (
                    <div key={group.id} style={{ border: '1px solid var(--border-subtle)', borderRadius: 10, overflow: 'hidden', background: '#fcfcfd' }}>
                      <div
                        className="row-between"
                        style={{ padding: '8px 12px', background: '#f8fafc', cursor: 'pointer', borderBottom: collapsed ? 'none' : '1px solid var(--border-subtle)' }}
                        onClick={() => toggleCollapseCat(group.id)}
                      >
                        <div className="row" style={{ gap: 6 }}>
                          {collapsed ? <ChevronRight size={14} color="#64748b" /> : <ChevronDown size={14} color="#64748b" />}
                          <strong style={{ fontSize: 12.5, color: 'var(--text-primary)' }}>{group.name}</strong>
                          <span className="badge badge-muted" style={{ fontSize: 10.5 }}>
                            已选 {selInGroup}/{group.items.length}
                          </span>
                        </div>
                        <button
                          type="button"
                          className="btn btn-xs btn-ghost"
                          onClick={e => { e.stopPropagation(); toggleCategoryCases(group.items) }}
                        >
                          {selInGroup === group.items.length ? '取消本类' : '全选本类'}
                        </button>
                      </div>
                      {!collapsed && (
                        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))', gap: 8, padding: 10 }}>
                          {group.items.map(c => (
                            <CaseCheckboxItem
                              key={c.id}
                              item={c}
                              checked={selectedCases.has(c.id)}
                              onToggle={toggleCase}
                              onInspect={item => setPanoramaReq({
                                mode,
                                variant: mode === 'without-skill' ? 'without-skill' : mode === 'custom' ? 'custom' : 'with-skill',
                                bank: bankId,
                                caseId: item.id,
                                pdk,
                                customSkills: mode === 'custom' ? [...customSkills] : undefined,
                                customTools: mode === 'custom' && restrictTools ? [...customTools] : undefined,
                                customFixture: mode === 'custom' && customFixture && customFixture !== 'default' ? customFixture : undefined,
                              })}
                            />
                          ))}
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        </div>

        {/* Right Sticky Summary & Launch Card */}
        <div className="card launch-sticky stack">
          <h3 className="card-title">本次任务概览</h3>

          <div className="stack-sm" style={{ fontSize: 13 }}>
            <div className="row-between">
              <span style={{ color: 'var(--text-tertiary)' }}>测试模式</span>
              <strong>{modeSpec?.label ?? mode}</strong>
            </div>
            {mode === 'custom' && (
              <>
                <div className="row-between">
                  <span style={{ color: 'var(--text-tertiary)' }}>已选技能</span>
                  <strong>{customSkills.size ? `${customSkills.size} 个` : '不带技能'}</strong>
                </div>
                <div className="row-between">
                  <span style={{ color: 'var(--text-tertiary)' }}>开放工具</span>
                  <strong>{restrictTools ? `${customTools.size} 个` : '全部默认'}</strong>
                </div>
                <div className="row-between">
                  <span style={{ color: 'var(--text-tertiary)' }}>运行沙箱</span>
                  <strong>{customFixture === 'default' ? '按题默认' : customFixture}</strong>
                </div>
              </>
            )}
            <div className="row-between">
              <span style={{ color: 'var(--text-tertiary)' }}>模型数量</span>
              <strong className="num">{selectedModels.size} 个</strong>
            </div>
            <div className="row-between">
              <span style={{ color: 'var(--text-tertiary)' }}>已选题目</span>
              <strong className="num">{validSelectedCaseIds.length} 题</strong>
            </div>
            <div className="row-between">
              <span style={{ color: 'var(--text-tertiary)' }}>每题次数</span>
              <strong className="num">{variantCount} × {repeats}</strong>
            </div>
            <div className="row-between" style={{ paddingTop: 10, borderTop: '1px solid var(--border-subtle)' }}>
              <span style={{ fontWeight: 600 }}>预计总执行样本</span>
              <strong className="num" style={{ fontSize: 22, color: 'var(--accent)' }}>{totalJobs} <span style={{ fontSize: 12, fontWeight: 400, color: 'var(--text-tertiary)' }}>次</span></strong>
            </div>
          </div>

          <div className="stack-sm" style={{ paddingTop: 10, borderTop: '1px solid var(--border-subtle)' }}>
            <div className="field">
              <label className="field-label">工艺 PDK 环境</label>
              <select className="select" value={pdk} onChange={e => setPdk(e.target.value)}>
                <option value="smic18mmrf">smic18mmrf — 中芯 180nm RF</option>
                <option value="tsmcN65">tsmcN65 — 台积电 65nm</option>
              </select>
            </div>
            <div className="field">
              <label className="field-label">每题重复次数</label>
              <input type="number" min={1} max={10} className="input num" value={repeats} onChange={e => setRepeats(Math.max(1, Math.min(10, Number(e.target.value) || 1)))} />
            </div>
            <div className="field">
              <label className="field-label">任务执行并发</label>
              <div className="row" style={{ gap: 6 }}>
                {([
                  [1, '串行 (1)'],
                  [2, '并行 (2路)'],
                  [4, '并行 (4路)'],
                ] as const).map(([val, label]) => (
                  <button
                    key={val}
                    type="button"
                    className={`chip-btn ${concurrency === val ? 'active' : ''}`}
                    style={{ flex: 1, justifyContent: 'center', fontSize: 12 }}
                    onClick={() => setConcurrency(val)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <span style={{ fontSize: 11, color: concurrency > 1 ? 'var(--warn-text)' : 'var(--text-tertiary)', marginTop: 3 }}>
                {concurrency > 1
                  ? '并行加速：Virtuoso GUI 与重型 Spectre 仿真自动单槽互斥，同组 repeats 自动错峰；若测精确响应速度建议用串行 1'
                  : '串行模式：零并发干扰，响应耗时与速度 (tok/s) 最精确'}
              </span>
            </div>
            <label className="row" style={{ fontSize: 12.5, color: 'var(--text-secondary)', cursor: 'pointer', marginTop: 4 }}>
              <input type="checkbox" checked={dryRun} onChange={e => setDryRun(e.target.checked)} />
              仅预演（不调用模型）
            </label>
          </div>

          <button
            type="button"
            className="btn btn-primary"
            style={{ width: '100%', padding: '10px 14px', fontSize: 14 }}
            disabled={submitting || totalJobs === 0}
            onClick={submit}
          >
            <Play size={15} /> {submitting ? '正在启动任务…' : dryRun ? '运行预演检查' : `开始执行 (${totalJobs} 次)`}
          </button>
        </div>
      </div>
      <ContextPanoramaModal request={panoramaReq} onClose={() => setPanoramaReq(null)} />
    </div>
  )
}
