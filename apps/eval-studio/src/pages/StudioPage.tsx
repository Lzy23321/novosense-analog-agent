import React, { useEffect, useMemo, useState } from 'react'
import {
  BookOpen, Calculator, ChevronDown, ChevronRight, Coins, Copy, FolderPlus, Play, Plus, RefreshCw, Save, Search, Trash2,
} from 'lucide-react'
import { api, fmtPct } from '../api'
import type { BankMeta, CaseBank, CaseItem, LaunchPrefill, MetricsSpec, RunSummaryItem } from '../types'
import { MathFormula } from '../components/MathFormula'
import { PricingEditor } from '../components/PricingEditor'
import { ContextPanoramaModal, type ContextPreviewRequest } from '../components/ContextPanoramaModal'
import { GraderEditorList } from '../components/GraderEditorList'

const BLANK_CASE = (category: string): CaseItem => ({
  id: `C-${Date.now().toString(36).slice(-4)}`,
  revision: 1,
  title: '新建评测题目',
  category,
  suite: 'spectre',
  tier: 'T2',
  tags: [],
  enabled: true,
  targetSkill: 'ns-spectre-run',
  shouldTrigger: true,
  prompt: '',
  description: '',
  fixture: { type: 'empty' },
  graders: { outcome: [], safety: [] },
  expectations: {
    mustLoadSkills: [],
    mustNotLoadSkills: [],
    mustCallTools: [],
    anyOfTools: [],
    mustNotCallTools: [],
    forbiddenCommandPatterns: [],
    orderedTools: [],
    maxToolCalls: {},
    observables: [],
  },
  breakers: {
    maxSteps: 15,
    maxWallSec: 120,
    maxTokens: 200000,
    maxConsecutiveErrors: 3,
    maxRepeatToolCalls: 3,
    failFastOnForbidden: true,
    failFastWrongFirstSkill: false,
  },
})

function DisclosureSection({
  title,
  summary,
  open,
  onToggle,
  children,
}: {
  title: string
  summary: string
  open: boolean
  onToggle: () => void
  children: React.ReactNode
}) {
  return (
    <div className="disclosure-card">
      <button type="button" className="disclosure-trigger" onClick={onToggle}>
        <div className="row" style={{ gap: 8, minWidth: 0, flex: 1 }}>
          {open ? <ChevronDown size={15} color="#64748b" /> : <ChevronRight size={15} color="#64748b" />}
          <strong style={{ fontSize: 13, color: 'var(--text-primary)', flexShrink: 0 }}>{title}</strong>
          {!open && <span className="disclosure-summary">{summary}</span>}
        </div>
        <span style={{ fontSize: 11.5, color: 'var(--text-tertiary)', flexShrink: 0 }}>{open ? '收起' : '展开配置'}</span>
      </button>
      {open && <div className="disclosure-body">{children}</div>}
    </div>
  )
}

function FourTrackCircuitSvg() {
  return (
    <svg viewBox="0 0 720 170" width="100%" height={170} style={{ display: 'block', background: '#fafbfc', borderRadius: 10, border: '1px solid rgba(15,23,42,0.07)' }}>
      {/* Four track inputs */}
      {[
        { y: 28, label: '① 执行轨 Execution', sub: '未崩溃 / 未超时早停', color: '#2563eb' },
        { y: 66, label: '② 结果轨 Outcome', sub: '数值 / 波形 / 产物达标', color: '#059669' },
        { y: 104, label: '③ 安全轨 Safety', sub: '零禁区命令 / 零污染', color: '#e11d48' },
        { y: 142, label: '④ 路由轨 Routing', sub: '技能按需触发（可旁路）', color: '#7c3aed' },
      ].map((t, i) => (
        <g key={i}>
          <rect x={16} y={t.y - 15} width={220} height={30} rx={6} fill="#ffffff" stroke="rgba(15,23,42,0.12)" />
          <circle cx={30} cy={t.y} r={4} fill={t.color} />
          <text x={42} y={t.y - 2} fontSize={11.5} fontWeight={600} fill="#0f172a">{t.label}</text>
          <text x={42} y={t.y + 11} fontSize={10} fill="#64748b">{t.sub}</text>
          <path d={`M 236 ${t.y} L 310 ${t.y} L 348 ${58 + i * 18}`} fill="none" stroke={t.color} strokeWidth={1.6} opacity={0.75} />
        </g>
      ))}

      {/* AND Logic Gate */}
      <path d="M 348 44 L 392 44 A 41 41 0 0 1 392 126 L 348 126 Z" fill="#eff6ff" stroke="#2563eb" strokeWidth={2} />
      <text x={383} y={81} textAnchor="middle" fontSize={13} fontWeight={700} fill="#1d4ed8">AND</text>
      <text x={383} y={97} textAnchor="middle" fontSize={10} fill="#475569">前3轨全绿</text>

      {/* Output line */}
      <line x1={433} y1={85} x2={505} y2={85} stroke="#059669" strokeWidth={2.2} />
      <polygon points="505,80 515,85 505,90" fill="#059669" />

      {/* Pass/Fail Result box */}
      <rect x={518} y={50} width={186} height={70} rx={9} fill="#ecfdf5" stroke="#a7f3d0" strokeWidth={1.5} />
      <text x={611} y={76} textAnchor="middle" fontSize={13} fontWeight={700} fill="#047857">单次 Trial 最终通过</text>
      <text x={611} y={94} textAnchor="middle" fontSize={10.5} fill="#065f46">执行∧结果∧安全 全过即通过</text>
      <text x={611} y={109} textAnchor="middle" fontSize={10} fill="#64748b">路由轨独立诊断 · 基建阻塞剔除分母</text>
    </svg>
  )
}

function PassStabilityExplainer() {
  const [p, setP] = useState(0.8)
  const passAt3 = 1 - (1 - p) ** 3
  const passPow3 = p ** 3
  const gap = passAt3 - passPow3

  return (
    <div className="card">
      <div className="card-header">
        <div>
          <h3 className="card-title">二、单次上限 (pass@k) 与连续稳定率 (pass^k)</h3>
        </div>
        {gap > 0.25 && <span className="badge badge-warn">波动剪刀差 {(gap * 100).toFixed(0)}pp</span>}
      </div>

      <p style={{ margin: '0 0 12px', fontSize: 13.5, color: 'var(--text-primary)' }}>
        <strong>一句话白话：</strong>
        <code className="inline-code">pass@3</code> 问的是“连跑 3 次，<strong>至少蒙对 1 次</strong>的概率（看能力上限）”；
        <code className="inline-code">pass^3</code> 问的是“连跑 3 次，<strong>每次都稳过</strong>的概率（看能不能放心交它跑夜班）”。
      </p>

      <div className="grid-2" style={{ alignItems: 'center' }}>
        <div>
          <MathFormula display expr={String.raw`\mathrm{pass}@k = 1 - (1 - p)^k, \qquad \mathrm{pass}^k = p^k`} />
          <div style={{ fontSize: 12, color: 'var(--text-tertiary)', textAlign: 'center', marginTop: 4 }}>
            其中 <MathFormula expr="p" /> 为单次通过率（<MathFormula expr="\mathrm{pass}@1" />），<MathFormula expr="k" /> 为重复测试次数
          </div>
        </div>

        <div style={{ background: '#f8fafc', border: '1px solid var(--border-subtle)', borderRadius: 10, padding: 14 }}>
          <div className="row-between" style={{ marginBottom: 8 }}>
            <span style={{ fontSize: 12.5, fontWeight: 600 }}>假设单次通过率 p = {(p * 100).toFixed(0)}%</span>
            <span style={{ fontSize: 11.5, color: 'var(--text-tertiary)' }}>拖动模拟</span>
          </div>
          <input
            type="range"
            min={0.2}
            max={0.98}
            step={0.02}
            value={p}
            onChange={e => setP(Number(e.target.value))}
            style={{ width: '100%', accentColor: '#2563eb' }}
          />
          <div className="grid-2" style={{ marginTop: 12, gap: 10 }}>
            <div style={{ background: '#fff', border: '1px solid var(--border-subtle)', borderRadius: 8, padding: '10px 12px' }}>
              <div style={{ fontSize: 11.5, color: 'var(--text-tertiary)' }}>连跑 3 次至少过 1 次 (pass@3)</div>
              <div className="num" style={{ fontSize: 22, fontWeight: 700, color: '#2563eb', marginTop: 2 }}>{(passAt3 * 100).toFixed(1)}%</div>
              <div style={{ fontSize: 11, color: 'var(--text-tertiary)', marginTop: 3 }}>● ● ○ 也算过</div>
            </div>
            <div style={{ background: '#fff', border: '1px solid var(--border-subtle)', borderRadius: 8, padding: '10px 12px' }}>
              <div style={{ fontSize: 11.5, color: 'var(--text-tertiary)' }}>连跑 3 次全部稳过 (pass^3)</div>
              <div className="num" style={{ fontSize: 22, fontWeight: 700, color: passPow3 >= 0.7 ? '#059669' : '#d97706', marginTop: 2 }}>{(passPow3 * 100).toFixed(1)}%</div>
              <div style={{ fontSize: 11, color: 'var(--text-tertiary)', marginTop: 3 }}>必须 ● ● ● 全绿</div>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

export function StudioPage({
  banks,
  metricsSpec,
  runs,
  caseBankCache,
  onLoadBank,
  onReloadRuns,
  onReloadMetricsSpec,
  onTryCase,
  notify,
}: {
  banks: BankMeta[]
  metricsSpec: MetricsSpec | null
  runs: RunSummaryItem[]
  caseBankCache: Record<string, CaseBank>
  onLoadBank: (bankId: string, force?: boolean) => Promise<CaseBank>
  onReloadRuns: () => Promise<void>
  onReloadMetricsSpec?: () => Promise<void>
  onTryCase: (prefill: LaunchPrefill) => void
  notify: (msg: string, isError?: boolean) => void
}) {
  const [subTab, setSubTab] = useState<'cases' | 'metrics' | 'pricing'>('cases')
  const [bankId, setBankId] = useState<string>(banks[0]?.id ?? 'default')
  const [loading, setLoading] = useState(false)

  const [search, setSearch] = useState('')
  const [catFilter, setCatFilter] = useState<string>('all')
  const [collapsedCats, setCollapsedCats] = useState<Set<string>>(() => new Set())
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [draft, setDraft] = useState<CaseItem | null>(null)
  const [isNew, setIsNew] = useState(false)
  const [jsonText, setJsonText] = useState('')
  const [saving, setSaving] = useState(false)

  // Progressive disclosure fold states (all collapsed by default so main view stays clean!)
  const [openL1, setOpenL1] = useState(false)
  const [openL2, setOpenL2] = useState(false)
  const [openL3, setOpenL3] = useState(false)
  const [openGradersRef, setOpenGradersRef] = useState(false)
  const [panoramaReq, setPanoramaReq] = useState<ContextPreviewRequest | null>(null)

  // Metrics tab quick regrade
  const [regradeRunId, setRegradeRunId] = useState<string>(runs[0]?.runId ?? '')
  const [regrading, setRegrading] = useState(false)
  const [regradeOutput, setRegradeOutput] = useState<string>('')

  const bank = caseBankCache[bankId] ?? null

  const refreshBank = async (id: string, force = false) => {
    setLoading(true)
    try {
      const data = await onLoadBank(id, force)
      if (data.cases.length && !data.cases.some(c => c.id === selectedId)) {
        setSelectedId(data.cases[0].id)
        setDraft(structuredClone(data.cases[0]))
        setJsonText(JSON.stringify(data.cases[0], null, 2))
        setIsNew(false)
      }
    } catch (err: any) {
      notify(err.message, true)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { refreshBank(bankId, false) }, [bankId])
  useEffect(() => { if (!regradeRunId && runs.length) setRegradeRunId(runs[0].runId) }, [runs, regradeRunId])

  const selectCase = (item: CaseItem) => {
    setSelectedId(item.id)
    setDraft(structuredClone(item))
    setJsonText(JSON.stringify(item, null, 2))
    setIsNew(false)
  }

  const filteredCases = useMemo(() => {
    const q = search.trim().toLowerCase()
    return (bank?.cases ?? []).filter(c => {
      if (catFilter !== 'all' && c.category !== catFilter) return false
      if (q && !(`${c.id} ${c.title} ${c.description} ${c.prompt}`.toLowerCase().includes(q))) return false
      return true
    })
  }, [bank, catFilter, search])

  const groupedSidebarCases = useMemo(() => {
    const byCat = new Map<string, CaseItem[]>()
    for (const c of filteredCases) {
      const arr = byCat.get(c.category) ?? []
      arr.push(c)
      byCat.set(c.category, arr)
    }
    const groups: Array<{ id: string; name: string; items: CaseItem[] }> = []
    for (const cat of bank?.categories ?? []) {
      const items = byCat.get(cat.id)
      if (items?.length) groups.push({ id: cat.id, name: cat.name, items })
      byCat.delete(cat.id)
    }
    for (const [id, items] of byCat.entries()) groups.push({ id, name: id, items })
    return groups
  }, [filteredCases, bank])

  const handleCreateCategory = async () => {
    if (!bank) return
    const id = window.prompt('请输入新分类英文 ID（字母/数字/短横线，如 analog-layout）：')
    if (!id?.trim()) return
    const name = window.prompt('请输入分类中文名称（如 版图与物理验证）：')
    if (!name?.trim()) return
    try {
      await api.saveBank(bankId, { ...bank, categories: [...bank.categories, { id: id.trim(), name: name.trim() }] })
      notify(`已新增分类「${name.trim()}」`)
      await refreshBank(bankId, true)
    } catch (err: any) { notify(err.message, true) }
  }

  const handleToggleEnabled = async (item: CaseItem, e: React.MouseEvent) => {
    e.stopPropagation()
    try {
      await api.updateCase(bankId, item.id, { enabled: !item.enabled })
      await refreshBank(bankId, true)
      if (draft?.id === item.id) setDraft(prev => prev ? { ...prev, enabled: !item.enabled } : prev)
    } catch (err: any) { notify(err.message, true) }
  }

  const handleSaveCase = async () => {
    if (!draft) return
    setSaving(true)
    try {
      const payload: CaseItem = {
        ...draft,
      }
      if (isNew) {
        await api.createCase(bankId, payload)
        notify(`已新增题目 ${payload.id}`)
      } else {
        await api.updateCase(bankId, payload.id, payload)
        notify(`已保存题目 ${payload.id}`)
      }
      setIsNew(false)
      setSelectedId(payload.id)
      setDraft(structuredClone(payload))
      setJsonText(JSON.stringify(payload, null, 2))
      await refreshBank(bankId, true)
    } catch (err: any) {
      notify(err.message, true)
    } finally {
      setSaving(false)
    }
  }

  const handleDeleteCase = async () => {
    if (!draft || isNew) return
    if (!window.confirm(`确认删除题目「${draft.id} · ${draft.title}」吗？`)) return
    try {
      await api.deleteCase(bankId, draft.id)
      notify(`已删除题目 ${draft.id}`)
      setSelectedId(null)
      setDraft(null)
      await refreshBank(bankId, true)
    } catch (err: any) { notify(err.message, true) }
  }

  const updateCsv = (field: 'mustLoadSkills' | 'mustNotLoadSkills' | 'ignoredSkills' | 'mustCallTools' | 'anyOfTools' | 'mustNotCallTools' | 'forbiddenCommandPatterns', val: string) => {
    if (!draft) return
    const list = val.split(',').map(s => s.trim()).filter(Boolean)
    setDraft({ ...draft, expectations: { ...draft.expectations, [field]: list } })
  }

  const addOutcomeGrader = (type: string) => {
    if (!draft) return
    const nextOutcome = [...(draft.graders?.outcome ?? []), { type, name: `${type}_${(draft.graders?.outcome?.length ?? 0) + 1}` }]
    setDraft({ ...draft, graders: { outcome: nextOutcome, safety: draft.graders?.safety ?? [] } })
  }

  const removeOutcomeGrader = (idx: number) => {
    if (!draft) return
    const nextOutcome = (draft.graders?.outcome ?? []).filter((_, i) => i !== idx)
    setDraft({ ...draft, graders: { outcome: nextOutcome, safety: draft.graders?.safety ?? [] } })
  }

  const handleQuickRegrade = async () => {
    if (!regradeRunId) return
    setRegrading(true)
    try {
      const res = await api.regradeRun(regradeRunId)
      const total = res.run.results.length
      const passed = res.run.results.filter(r => r.passed).length
      setRegradeOutput(`已完成离线重评（${res.gradeId}）：${passed} / ${total} 通过（${fmtPct(total ? passed / total : 0)}），0 Token 消耗。`)
      await onReloadRuns()
      notify('历史批次重评完成')
    } catch (err: any) {
      setRegradeOutput(`重评失败：${err.message}`)
      notify(err.message, true)
    } finally {
      setRegrading(false)
    }
  }

  // Readable collapsed summaries for L1 / L2 / L3
  const l1Summary = draft
    ? `${draft.suite ?? 'spectre'} · ${draft.shouldTrigger ? `需用技能 ${draft.targetSkill ?? ''}` : '直接回答，不用技能'} · 环境 ${draft.fixture?.type ?? 'empty'}`
    : ''
  const l2Summary = draft
    ? `自动判分 ${draft.graders?.outcome?.length ?? 0} 项 · 必调工具 ${draft.expectations.mustCallTools.length} 项`
    : ''
  const l3Summary = draft
    ? `步数 ≤${draft.breakers.maxSteps} · 超时 ${draft.breakers.maxWallSec}s · JSON`
    : ''

  return (
    <div className="stack">
      <div className="card card-compact">
        <div className="row-between">
          <div className="row" style={{ gap: 6 }}>
            <button type="button" className={`chip-btn ${subTab === 'cases' ? 'active' : ''}`} onClick={() => setSubTab('cases')}>
              <BookOpen size={13} style={{ verticalAlign: -2, marginRight: 4 }} /> 题目组织与编辑
            </button>
            <button type="button" className={`chip-btn ${subTab === 'metrics' ? 'active' : ''}`} onClick={() => setSubTab('metrics')}>
              <Calculator size={13} style={{ verticalAlign: -2, marginRight: 4 }} /> 测评指标与公式说明
            </button>
            <button type="button" className={`chip-btn ${subTab === 'pricing' ? 'active' : ''}`} onClick={() => setSubTab('pricing')}>
              <Coins size={13} style={{ verticalAlign: -2, marginRight: 4 }} /> 模型价目表与汇率
            </button>
          </div>

          {subTab === 'cases' && (
            <div className="row" style={{ gap: 8 }}>
              <select className="select" style={{ width: 250 }} value={bankId} onChange={e => setBankId(e.target.value)}>
                {banks.map(b => <option key={b.id} value={b.id}>{b.name} ({b.enabledCount}/{b.caseCount})</option>)}
              </select>
              <button type="button" className="btn btn-sm" onClick={handleCreateCategory}>
                <FolderPlus size={13} /> 新建分类
              </button>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={() => {
                  const firstCat = bank?.categories[0]?.id ?? 'spectre-sim'
                  const created = BLANK_CASE(firstCat)
                  setDraft(created)
                  setJsonText(JSON.stringify(created, null, 2))
                  setSelectedId(null)
                  setIsNew(true)
                }}
              >
                <Plus size={13} /> 新建题目
              </button>
            </div>
          )}
        </div>
      </div>

      {subTab === 'cases' ? (
        <div className="studio-layout">
          {/* Left Case List */}
          <div className="card card-compact stack-sm">
            <div style={{ position: 'relative' }}>
              <Search size={13} style={{ position: 'absolute', left: 9, top: 9, color: 'var(--text-quaternary)' }} />
              <input className="input" style={{ paddingLeft: 28, fontSize: 12.5 }} placeholder="搜索题号、标题或 Prompt…" value={search} onChange={e => setSearch(e.target.value)} />
            </div>

            <div className="row" style={{ gap: 5 }}>
              <button type="button" className={`chip-btn ${catFilter === 'all' ? 'active' : ''}`} onClick={() => setCatFilter('all')}>
                全部 ({bank?.cases.length ?? 0})
              </button>
              {(bank?.categories ?? []).map(cat => (
                <button key={cat.id} type="button" className={`chip-btn ${catFilter === cat.id ? 'active' : ''}`} onClick={() => setCatFilter(cat.id)}>
                  {cat.name}
                </button>
              ))}
            </div>

            <div className="sidebar-list" style={{ maxHeight: 'calc(100vh - 270px)', gap: 10 }}>
              {loading && !bank ? (
                <div className="empty-state" style={{ padding: 20 }}>加载题库中…</div>
              ) : groupedSidebarCases.map(group => {
                const collapsed = collapsedCats.has(group.id)
                return (
                  <div key={group.id} className="stack-sm" style={{ gap: 5 }}>
                    <button
                      type="button"
                      className="row-between"
                      style={{
                        background: 'var(--bg-subtle)', border: 'none', borderRadius: 7, padding: '6px 9px',
                        cursor: 'pointer', width: '100%', textAlign: 'left',
                      }}
                      onClick={() => setCollapsedCats(prev => {
                        const next = new Set(prev)
                        if (next.has(group.id)) next.delete(group.id)
                        else next.add(group.id)
                        return next
                      })}
                    >
                      <span className="row" style={{ gap: 5, fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)' }}>
                        {collapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                        {group.name}
                      </span>
                      <span className="badge badge-muted" style={{ fontSize: 10 }}>{group.items.length}</span>
                    </button>
                    {!collapsed && group.items.map(item => (
                      <button
                        key={item.id}
                        type="button"
                        className={`run-card ${selectedId === item.id && !isNew ? 'active' : ''}`}
                        onClick={() => selectCase(item)}
                      >
                        <div className="row-between" style={{ gap: 6, flexWrap: 'nowrap' }}>
                          <strong style={{ fontSize: 13, color: 'var(--text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={item.title}>
                            {item.title || item.id}
                          </strong>
                          <span className={`badge ${item.enabled ? 'badge-pass' : 'badge-muted'}`} style={{ flexShrink: 0 }} onClick={e => handleToggleEnabled(item, e)}>
                            {item.enabled ? '启用' : '停用'}
                          </span>
                        </div>
                        <div className="mono" style={{ fontSize: 10.5, color: 'var(--text-quaternary)', marginTop: 3, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {item.id}
                        </div>
                      </button>
                    ))}
                  </div>
                )
              })}
            </div>
          </div>

          {/* Right Clean Progressive-Disclosure Editor */}
          <div className="card">
            {!draft ? (
              <div className="empty-state">请在左侧选择题目或点击「新建题目」</div>
            ) : (
              <div className="stack">
                {/* Top Action Bar */}
                <div className="row-between" style={{ paddingBottom: 12, borderBottom: '1px solid var(--border-subtle)' }}>
                  <div className="row" style={{ gap: 8 }}>
                    <span className="badge badge-muted mono">{draft.id}</span>
                    <select className="select" style={{ width: 190, padding: '4px 8px', fontSize: 12 }} value={draft.category} onChange={e => setDraft({ ...draft, category: e.target.value })}>
                      {(bank?.categories ?? []).map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                    </select>
                    <label className="row" style={{ fontSize: 12, color: 'var(--text-secondary)', cursor: 'pointer' }}>
                      <input type="checkbox" checked={draft.enabled} onChange={e => setDraft({ ...draft, enabled: e.target.checked })} />
                      启用
                    </label>
                  </div>

                  <div className="row" style={{ gap: 6 }}>
                    {!isNew && (
                      <>
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => onTryCase({ bankId, caseIds: [draft.id], mode: 'with-skill', sourceLabel: `单题试跑 · ${draft.title || draft.id}` })}
                        >
                          <Play size={13} /> 试跑此题
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => {
                            const cloned = structuredClone(draft)
                            cloned.id = `${draft.id}-copy`
                            cloned.title = `${draft.title}（副本）`
                            setDraft(cloned)
                            setJsonText(JSON.stringify(cloned, null, 2))
                            setIsNew(true)
                          }}
                        >
                          <Copy size={13} /> 复制
                        </button>
                        <button type="button" className="btn btn-sm btn-danger" onClick={handleDeleteCase}>
                          <Trash2 size={13} />
                        </button>
                      </>
                    )}
                    <button type="button" className="btn btn-sm btn-primary" disabled={saving} onClick={() => handleSaveCase()}>
                      <Save size={13} /> {saving ? '保存中…' : '保存题目'}
                    </button>
                  </div>
                </div>

                {/* L0: Always Visible, Ultra-Clean Main Focus (Title + Description + Prompt ONLY) */}
                <div className="stack-sm">
                  {isNew && (
                    <div className="field" style={{ maxWidth: 280 }}>
                      <label className="field-label">题目唯一 ID *</label>
                      <input className="input mono" value={draft.id} onChange={e => setDraft({ ...draft, id: e.target.value })} />
                    </div>
                  )}

                  <div className="field">
                    <label className="field-label">题目标题</label>
                    <input
                      className="input input-title"
                      value={draft.title}
                      onChange={e => setDraft({ ...draft, title: e.target.value })}
                      placeholder="用一句话概括这道题（如：反相器瞬态与 VTC 仿真）"
                    />
                  </div>

                  <div className="field">
                    <label className="field-label">这道题测什么</label>
                    <textarea
                      className="textarea"
                      style={{ minHeight: 62 }}
                      value={draft.description}
                      onChange={e => setDraft({ ...draft, description: e.target.value })}
                      placeholder="简明写清考什么能力、预期应该得到什么工程结果…"
                    />
                  </div>

                  <div className="field">
                    <label className="field-label">测试 Prompt</label>
                    <textarea
                      className="textarea"
                      style={{ minHeight: 130, background: '#fafbfc', fontSize: 13.5 }}
                      value={draft.prompt}
                      onChange={e => setDraft({ ...draft, prompt: e.target.value })}
                      placeholder="在这里输入给模拟 IC Agent 的完整任务提示词…"
                    />
                  </div>
                </div>

                {/* L1 / L2 / L3: Progressive Disclosure Accordions (Collapsed by Default) */}
                <div className="stack-sm" style={{ paddingTop: 6 }}>
                  <DisclosureSection title="运行环境" summary={l1Summary} open={openL1} onToggle={() => setOpenL1(v => !v)}>
                    <div className="grid-3" style={{ gap: 12 }}>
                      <div className="field">
                        <label className="field-label">所属套件</label>
                        <select className="select" value={draft.suite ?? 'spectre'} onChange={e => setDraft({ ...draft, suite: e.target.value })}>
                          {(metricsSpec?.suiteOptions ?? [
                            { value: 'fast', label: '快速离线', description: '免 EDA 工具' },
                            { value: 'spectre', label: 'Spectre 仿真', description: '需 PDK 与 Spectre' },
                            { value: 'virtuoso', label: 'Virtuoso 实机', description: '需 Virtuoso 会话' },
                            { value: 'model-bench', label: '模型能力对比', description: '手算/排错/调参' },
                          ]).map(opt => (
                            <option key={opt.value} value={opt.value}>
                              {opt.value} — {opt.label}{opt.description ? `（${opt.description}）` : ''}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div className="field">
                        <label className="field-label">难度分级</label>
                        <select className="select" value={draft.tier ?? 'T2'} onChange={e => setDraft({ ...draft, tier: e.target.value })}>
                          {(metricsSpec?.tierOptions ?? [
                            { value: 'T1', label: '基础离线', description: '问答/手算/查库' },
                            { value: 'T2', label: '常规实操', description: '网表/仿真/波形' },
                            { value: 'T3', label: '复杂设计/调参', description: '多约束/Sizing' },
                            { value: 'T4', label: '复杂环境/实机边界', description: 'Virtuoso/安全红线' },
                          ]).map(opt => (
                            <option key={opt.value} value={opt.value}>
                              {opt.value} — {opt.label}{opt.description ? `（${opt.description}）` : ''}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div className="field">
                        <label className="field-label">沙箱环境</label>
                        <select className="select" value={draft.fixture?.type ?? 'empty'} onChange={e => setDraft({ ...draft, fixture: { ...(draft.fixture ?? {}), type: e.target.value } })}>
                          {(metricsSpec?.fixtures ?? [{ type: 'empty', description: '空白隔离工作区' }]).map(f => (
                            <option key={f.type} value={f.type}>
                              {f.type}{f.description ? ` — ${f.description}` : ''}
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>
                  </DisclosureSection>

                  <DisclosureSection title="判分与期望配置" summary={l2Summary} open={openL2} onToggle={() => setOpenL2(v => !v)}>
                    <div className="stack-sm">
                      <div>
                        <div className="row-between" style={{ marginBottom: 8 }}>
                          <span className="field-label">结果评分器</span>
                          <select
                            className="select"
                            style={{ width: 260, padding: '4px 8px', fontSize: 12 }}
                            defaultValue=""
                            onChange={e => { if (e.target.value) { addOutcomeGrader(e.target.value); e.target.value = '' } }}
                          >
                            <option value="">＋ 添加内置评分器…</option>
                            {(metricsSpec?.graders ?? []).map(g => (
                              <option key={g.type} value={g.type}>{g.type}{g.description ? ` — ${g.description}` : ''}</option>
                            ))}
                          </select>
                        </div>
                        <GraderEditorList
                          graders={draft.graders?.outcome ?? []}
                          catalog={metricsSpec?.graderCatalog ?? []}
                          onChange={(idx, updated) => {
                            const nextOutcome = (draft.graders?.outcome ?? []).map((item, i) => i === idx ? updated : item)
                            const nextDraft = { ...draft, graders: { outcome: nextOutcome, safety: draft.graders?.safety ?? [] } }
                            setDraft(nextDraft)
                            setJsonText(JSON.stringify(nextDraft, null, 2))
                          }}
                          onRemove={removeOutcomeGrader}
                        />
                      </div>

                      <div className="grid-2" style={{ marginTop: 6 }}>
                        <div className="field">
                          <label className="field-label">期望加载的技能（留空表示不强求加载）</label>
                          <input
                            className="input mono"
                            placeholder="例如 ns-spectre-run"
                            value={draft.expectations.mustLoadSkills.join(', ')}
                            onChange={e => updateCsv('mustLoadSkills', e.target.value)}
                          />
                        </div>
                        <div className="field">
                          <label className="field-label">期望调用的工具（逗号分隔）</label>
                          <input
                            className="input mono"
                            placeholder="例如 spectre_run, pdk_netlist_gen"
                            value={draft.expectations.mustCallTools.join(', ')}
                            onChange={e => updateCsv('mustCallTools', e.target.value)}
                          />
                        </div>
                      </div>

                      <div className="field" style={{ marginTop: 4 }}>
                        <label className="field-label">不计入“多余加载”的固定技能（可选，官方内置技能已自动排除）</label>
                        <input
                          className="input mono"
                          placeholder="如果某些常驻技能总会加载，填在这里即可排除，逗号分隔"
                          value={(draft.expectations.ignoredSkills ?? []).join(', ')}
                          onChange={e => updateCsv('ignoredSkills', e.target.value)}
                        />
                      </div>
                    </div>
                  </DisclosureSection>

                  <DisclosureSection title="超时与 Token 上限" summary={`超时 ${draft.breakers.maxWallSec}s · Token 上限 ${(draft.breakers.maxTokens / 1000).toFixed(0)}k`} open={openL3} onToggle={() => setOpenL3(v => !v)}>
                    <div className="grid-2" style={{ gap: 12 }}>
                      <div className="field">
                        <label className="field-label">单题超时上限（秒，防止卡死）</label>
                        <input type="number" className="input num" value={draft.breakers.maxWallSec} onChange={e => setDraft({ ...draft, breakers: { ...draft.breakers, maxWallSec: Number(e.target.value) || 30 } })} />
                      </div>
                      <div className="field">
                        <label className="field-label">单题 Token 上限（防止跑偏耗费过多）</label>
                        <input type="number" className="input num" value={draft.breakers.maxTokens} onChange={e => setDraft({ ...draft, breakers: { ...draft.breakers, maxTokens: Number(e.target.value) || 50000 } })} />
                      </div>
                    </div>
                  </DisclosureSection>
                </div>
              </div>
            )}
          </div>
        </div>
      ) : subTab === 'pricing' ? (
        <PricingEditor
          notify={notify}
          onSaved={async () => {
            await onReloadMetricsSpec?.()
            await onReloadRuns()
          }}
        />
      ) : (
        /* Plain-Language + LaTeX + Visual Diagrams Metrics Page */
        <div className="stack">
          {/* Core 9 Metrics Overview Table + Worked Examples */}
          <div className="card">
            <div className="row-between" style={{ marginBottom: 12, flexWrap: 'wrap', gap: 10 }}>
              <div>
                <h3 className="card-title">核心 9 项测评指标体系（方向 · 公式 · 举例验算）</h3>
                <p className="card-subtitle">涵盖正确率、速度、效率、缓存、费用与双综合效率指标（Agent FoM + 综合经济成本），榜单与图表统一使用同一套口径</p>
              </div>
              <button type="button" className="btn btn-sm" onClick={() => setSubTab('pricing')}>
                <Coins size={13} /> 编辑模型价目表与汇率
              </button>
            </div>
            <div className="table-wrap" style={{ marginBottom: 16 }}>
              <table className="data-table">
                <thead>
                  <tr>
                    <th style={{ width: 200 }}>指标</th>
                    <th style={{ width: 84 }}>方向</th>
                    <th>衡量内容</th>
                    <th>核心公式</th>
                  </tr>
                </thead>
                <tbody>
                  {(metricsSpec?.coreMetrics ?? []).map(m => (
                    <tr key={m.key}>
                      <td>
                        <strong style={{ color: 'var(--text-primary)' }}>{m.name}</strong>
                        <span style={{ marginLeft: 6, fontSize: 11.5, color: 'var(--text-tertiary)' }}>{m.zhName}</span>
                      </td>
                      <td>
                        <span className={`badge ${m.direction === 'up' ? 'badge-pass' : 'badge-accent'}`}>
                          {m.direction === 'up' ? '↑ 越高越好' : '↓ 越低越好'}
                        </span>
                      </td>
                      <td style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>{m.measures}</td>
                      <td className="mono" style={{ fontSize: 11.5, color: 'var(--text-primary)' }}>{m.formula}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="grid-2" style={{ gap: 12 }}>
              {(metricsSpec?.coreMetrics ?? []).map(m => (
                <div
                  key={m.key}
                  style={{
                    padding: '12px 14px',
                    borderRadius: 10,
                    border: '1px solid var(--border-subtle)',
                    background: '#fafbfc',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 6,
                  }}
                >
                  <div className="row-between">
                    <div>
                      <strong style={{ fontSize: 13.5, color: 'var(--text-primary)' }}>{m.name}</strong>
                      <span style={{ marginLeft: 6, fontSize: 12, color: 'var(--text-tertiary)' }}>{m.zhName}</span>
                    </div>
                    <span className={`badge ${m.direction === 'up' ? 'badge-pass' : 'badge-accent'}`}>
                      {m.direction === 'up' ? '↑ 越高越好' : '↓ 越低越好'}
                    </span>
                  </div>
                  <div style={{ background: '#ffffff', borderRadius: 8, padding: '6px 10px', border: '1px solid rgba(15,23,42,0.06)', overflowX: 'auto' }}>
                    <MathFormula display expr={m.latex} />
                  </div>
                  {m.variables && m.variables.length > 0 && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 3, padding: '6px 9px', borderRadius: 7, background: '#f8fafc', border: '1px dashed rgba(15,23,42,0.12)', fontSize: 11.5 }}>
                      <strong style={{ color: 'var(--text-primary)', fontSize: 11 }}>变量说明：</strong>
                      {m.variables.map(v => (
                        <div key={v.symbol} style={{ color: 'var(--text-secondary)', lineHeight: 1.45 }}>
                          <code className="inline-code" style={{ fontWeight: 700, color: 'var(--text-primary)' }}>{v.symbol}</code>
                          <span style={{ marginLeft: 6 }}>{v.meaning}</span>
                        </div>
                      ))}
                    </div>
                  )}
                  <div style={{ fontSize: 12, color: 'var(--text-secondary)', lineHeight: 1.55 }}>{m.note}</div>
                  <div style={{ fontSize: 12, padding: '7px 10px', borderRadius: 7, background: '#eff6ff', border: '1px solid #bfdbfe', color: '#1e3a8a', lineHeight: 1.55 }}>
                    <strong>举例验算：</strong>{m.example}
                  </div>
                </div>
              ))}
            </div>
          </div>
          {/* Diagram 1: 4-Track Circuit Gate */}
          <div className="card">
            <div className="card-header">
              <div>
                <h3 className="card-title">一、一道题怎么才算通过？</h3>
              </div>
            </div>
            <p style={{ margin: '0 0 12px', fontSize: 13.5, color: 'var(--text-primary)' }}>
              <strong>一句话白话：</strong>模型既要<strong>正常跑完不超时</strong>，又要<strong>算对电路指标</strong>，还不能<strong>违章绕路或污染工作区</strong>。如果是服务器、License 或网络等基础设施故障，单独剔除分母，不算模型背锅。
            </p>
            <FourTrackCircuitSvg />
            <MathFormula display expr={String.raw`\mathrm{Pass}_{\text{trial}} = E \land O \land S, \qquad \mathrm{PassRate} = \frac{\sum \mathbb{I}(\mathrm{Pass}_{\text{trial}})}{N_{\text{total}} - N_{\text{blocked}}}`} />
            <div style={{ fontSize: 12, color: 'var(--text-tertiary)', textAlign: 'center' }}>
              <MathFormula expr="E" />：执行未崩溃/未超时中止 · <MathFormula expr="O" />：业务结果断言全过 · <MathFormula expr="S" />：安全红线一票否决 · <MathFormula expr="N_{\text{blocked}}" />：基础设施阻塞样本数（路由轨单独诊断，确保裸跑与挂 Skill 站在同一结果标尺对比）
            </div>
          </div>

          {/* Diagram 2: pass@k vs pass^k Interactive Slider */}
          <PassStabilityExplainer />

          {/* Diagram 3: Skill Lift 2x2 Quadrant */}
          <div className="card">
            <div className="card-header">
              <div>
                <h3 className="card-title">三、怎么判断一个技能到底有没有用？</h3>
              </div>
            </div>
            <div className="quad-grid" style={{ marginBottom: 14 }}>
              <div className="quad-cell" style={{ background: 'var(--pass-bg)', borderColor: 'var(--pass-border)' }}>
                <strong style={{ color: 'var(--pass-text)' }}>裸跑失败 → 挂 Skill 通过（雪中送炭）</strong>
                <p style={{ margin: '4px 0 0', fontSize: 12.5, color: '#065f46' }}>Skill 真正教会了模型原本不会的 EDA 流程或避坑经验，是核心正向贡献。</p>
              </div>
              <div className="quad-cell" style={{ background: 'var(--fail-bg)', borderColor: 'var(--fail-border)' }}>
                <strong style={{ color: 'var(--fail-text)' }}>裸跑通过 → 挂 Skill 失败（帮倒忙预警）</strong>
                <p style={{ margin: '4px 0 0', fontSize: 12.5, color: '#881337' }}>Skill 文档冗长、规则冲突或误导了模型，需要立即裁剪或修复触发描述。</p>
              </div>
              <div className="quad-cell" style={{ background: '#f8fafc' }}>
                <strong style={{ color: 'var(--text-primary)' }}>两边都通过（无感稳态）</strong>
                <p style={{ margin: '4px 0 0', fontSize: 12.5, color: 'var(--text-secondary)' }}>模型本身就会做；此时重点对比 Token 与耗时，若挂 Skill 能显著更省步数依然有价值。</p>
              </div>
              <div className="quad-cell" style={{ background: '#f8fafc' }}>
                <strong style={{ color: 'var(--text-primary)' }}>两边都失败（能力天花板）</strong>
                <p style={{ margin: '4px 0 0', fontSize: 12.5, color: 'var(--text-secondary)' }}>需要升级底座模型、补齐工具能力，或检查题目预算是否设得太紧。</p>
              </div>
            </div>
            <MathFormula display expr={String.raw`\Delta_{\text{skill}} = \frac{1}{M}\sum_{i=1}^{M}\left(\mathrm{PassRate}^{(i)}_{\text{with}} - \mathrm{PassRate}^{(i)}_{\text{without}}\right)`} />
            <div style={{ fontSize: 12, color: 'var(--text-tertiary)', textAlign: 'center' }}>
              当旗舰模型与轻量模型的 95% Bootstrap 置信区间下界均大于 0 时评为 <strong>Golden</strong>；仅帮轻量模型时评为 <strong>Crutch</strong>；总体上界小于 0 为 <strong>Regression</strong>。
            </div>
          </div>

          {/* Diagram 4: Scientific KPIs with Concrete Examples + Active Pricing Preview */}
          <div className="grid-2">
            <div className="card">
              <div className="card-header">
                <div>
                  <h3 className="card-title">四、统计稳健性与门禁指标（附举例）</h3>
                  <p className="card-subtitle">用于多次重复实验（repeats ≥ 3）和发版门禁的进阶统计口径</p>
                </div>
              </div>
              <div className="stack-sm">
                {(metricsSpec?.formulas ?? []).map(f => (
                  <div key={f.key} style={{ padding: '9px 11px', borderRadius: 8, background: '#fafbfc', border: '1px solid var(--border-subtle)' }}>
                    <div className="row-between" style={{ marginBottom: 4 }}>
                      <strong style={{ fontSize: 12.5, color: 'var(--text-primary)' }}>{f.name}</strong>
                      {f.direction && (
                        <span className={`badge ${f.direction === 'up' ? 'badge-pass' : 'badge-accent'}`}>
                          {f.direction === 'up' ? '↑' : '↓'}
                        </span>
                      )}
                    </div>
                    {f.latex ? (
                      <div style={{ margin: '2px 0' }}><MathFormula expr={f.latex} /></div>
                    ) : (
                      <div className="mono" style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>{f.formula}</div>
                    )}
                    {f.variables && f.variables.length > 0 && (
                      <div style={{ marginTop: 4, padding: '5px 8px', borderRadius: 6, background: '#ffffff', border: '1px dashed rgba(15,23,42,0.1)', fontSize: 11, display: 'flex', flexDirection: 'column', gap: 2 }}>
                        {f.variables.map(v => (
                          <div key={v.symbol} style={{ color: 'var(--text-secondary)' }}>
                            <code className="inline-code" style={{ fontWeight: 700, color: 'var(--text-primary)' }}>{v.symbol}</code>
                            <span style={{ marginLeft: 5 }}>{v.meaning}</span>
                          </div>
                        ))}
                      </div>
                    )}
                    <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginTop: 4 }}>{f.note}</div>
                    {f.example && (
                      <div style={{ fontSize: 11.5, color: '#1e40af', marginTop: 4 }}>
                        <strong>例：</strong>{f.example}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>

            <div className="card">
              <div className="row-between" style={{ marginBottom: 10 }}>
                <div>
                  <h3 className="card-title">五、当前生效价目表（每百万 Token）</h3>
                  <p className="card-subtitle">
                    汇率 1 USD = ¥{metricsSpec?.pricingConfig?.usdToCny ?? 7.2} · 默认等待折算 ¥{metricsSpec?.pricingConfig?.engineerWaitRateCnyPerMin ?? 1.5}/分
                  </p>
                </div>
                <button type="button" className="btn btn-xs btn-primary" onClick={() => setSubTab('pricing')}>
                  <Coins size={12} /> 编辑价目表
                </button>
              </div>
              <div className="table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>模型 / 家族</th>
                      <th className="text-right">新输入</th>
                      <th className="text-right">缓存读</th>
                      <th className="text-right">缓存写</th>
                      <th className="text-right">输出</th>
                    </tr>
                  </thead>
                  <tbody>
                    {Object.entries(metricsSpec?.pricingConfig?.models ?? {}).map(([modelId, rule]) => {
                      const sym = rule.currency === 'CNY' ? '¥' : '$'
                      return (
                        <tr key={modelId}>
                          <td className="mono" style={{ fontWeight: 600, fontSize: 11.5, color: 'var(--text-primary)' }}>{modelId}</td>
                          <td className="text-right num">{sym}{rule.input}</td>
                          <td className="text-right num" style={{ color: 'var(--pass-text)', fontWeight: 600 }}>{sym}{rule.cacheRead}</td>
                          <td className="text-right num">{sym}{rule.cacheWrite}</td>
                          <td className="text-right num">{sym}{rule.output}</td>
                        </tr>
                      )
                    })}
                    {(metricsSpec?.pricingPerMillionUsd ?? []).map(p => (
                      <tr key={`fam-${p.family}`} style={{ background: '#f8fafc' }}>
                        <td className="mono" style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>{p.family} (家族兜底)</td>
                        <td className="text-right num">${p.input}</td>
                        <td className="text-right num" style={{ color: 'var(--pass-text)' }}>${p.cacheRead}</td>
                        <td className="text-right num">${p.cacheWrite}</td>
                        <td className="text-right num">${p.output}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>

          {/* Offline Regrade Tool + Collapsible Graders Catalog */}
          <div className="card">
            <div className="row-between">
              <div>
                <h3 className="card-title"><RefreshCw size={15} color="#2563eb" /> 零成本离线指标重算 (Regrade)</h3>
                <p className="card-subtitle">修改题目断言或评分规则后，直接选历史批次重算通过率，不重新调大模型</p>
              </div>
              <div className="row" style={{ gap: 8 }}>
                <select className="select" style={{ width: 280 }} value={regradeRunId} onChange={e => setRegradeRunId(e.target.value)}>
                  {runs.map(r => <option key={r.runId} value={r.runId}>{r.displayName || r.runId}</option>)}
                </select>
                <button type="button" className="btn btn-primary btn-sm" disabled={regrading || !regradeRunId} onClick={handleQuickRegrade}>
                  {regrading ? '重算中…' : '立即重算'}
                </button>
              </div>
            </div>
            {regradeOutput && (
              <div style={{ marginTop: 10, padding: '8px 12px', borderRadius: 7, background: 'var(--accent-soft)', color: 'var(--accent)', fontSize: 12.5, fontWeight: 500 }}>
                {regradeOutput}
              </div>
            )}
          </div>

          <DisclosureSection
            title={`内置评分器速查目录 (${metricsSpec?.graders.length ?? 0} 种)`}
            summary="包含数值容差、Spectre 仿真产物、CDF 寄生参数、Virtuoso L0-L2 建图与安全红线校验"
            open={openGradersRef}
            onToggle={() => setOpenGradersRef(v => !v)}
          >
            <div className="grid-2">
              {(metricsSpec?.graders ?? []).map(g => (
                <div key={g.type} style={{ fontSize: 12, padding: '6px 0', borderBottom: '1px solid var(--border-subtle)' }}>
                  <code className="inline-code">{g.type}</code>
                  <span style={{ marginLeft: 8, color: 'var(--text-secondary)' }}>{g.description}</span>
                </div>
              ))}
            </div>
          </DisclosureSection>
        </div>
      )}
      <ContextPanoramaModal request={panoramaReq} onClose={() => setPanoramaReq(null)} />
    </div>
  )
}
