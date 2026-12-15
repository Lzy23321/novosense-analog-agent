import React, { useEffect, useState } from 'react'
import { ChevronDown, ChevronRight, FolderTree, Layers, Scale, Shield, Wrench, X } from 'lucide-react'
import { api, variantLabel } from '../api'
import type { CaseItem, ContextPreviewResponse } from '../types'

export interface ContextPreviewRequest {
  bank?: string
  caseId?: string | null
  caseDraft?: Partial<CaseItem> | null
  mode: string
  variant?: string | null
  pdk?: string
  customSkills?: string[] | null
  customTools?: string[] | null
  customFixture?: string | null
  initialTab?: 'mode' | 'env' | 'grade'
}

export function ContextPanoramaModal({
  request,
  onClose,
}: {
  request: ContextPreviewRequest | null
  onClose: () => void
}) {
  const [data, setData] = useState<ContextPreviewResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [tab, setTab] = useState<'mode' | 'env' | 'grade'>('mode')
  const [selectedVariant, setSelectedVariant] = useState<string | null>(null)
  const [selectedFileId, setSelectedFileId] = useState<string | null>(null)
  const [expandedPrompts, setExpandedPrompts] = useState<Record<string, boolean>>({})
  const [expandedSkills, setExpandedSkills] = useState<Record<string, boolean>>({})

  useEffect(() => {
    if (!request) return
    setTab(request.initialTab ?? 'mode')
    setSelectedVariant(request.variant ?? null)
  }, [request])

  useEffect(() => {
    if (!request) return
    let cancelled = false
    setLoading(true)
    setError(null)
    api.contextPreview({
      bank: request.bank,
      caseId: request.caseId,
      caseDraft: request.caseDraft,
      mode: request.mode,
      variant: selectedVariant ?? request.variant ?? null,
      pdk: request.pdk ?? 'smic18mmrf',
      customSkills: request.customSkills ?? null,
      customTools: request.customTools ?? null,
      customFixture: request.customFixture ?? null,
    })
      .then(res => {
        if (cancelled) return
        setData(res)
        setSelectedFileId(res.fixture.nodes[0]?.id ?? null)
      })
      .catch(err => {
        if (!cancelled) setError(err?.message || '加载测试背景失败')
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => { cancelled = true }
  }, [request, selectedVariant])

  useEffect(() => {
    if (!request) return
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [request, onClose])

  if (!request) return null

  const activeNode = data?.fixture.nodes.find(n => n.id === selectedFileId) ?? data?.fixture.nodes[0] ?? null
  const exposedSkills = (data?.skills ?? []).filter(s => s.exposed)
  const blockedSkills = (data?.skills ?? []).filter(s => !s.exposed)

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-dialog" style={{ maxWidth: 980, width: '94vw', maxHeight: '90vh', display: 'flex', flexDirection: 'column' }} onClick={e => e.stopPropagation()}>
        <div className="modal-header">
          <div>
            <h3 style={{ margin: 0, fontSize: 15.5 }}>
              题目三维全景检查器：怎么测 × 在哪测 × 怎么判分
            </h3>
            <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 2 }}>
              {data?.caseTitle ? `${data.caseTitle} (${data.caseId})` : '当前测试模式与环境配置预览'} · {data?.modeLabel ?? request.mode}
            </div>
          </div>
          <button type="button" className="btn btn-xs btn-ghost" onClick={onClose}><X size={15} /></button>
        </div>

        <div className="modal-body" style={{ overflowY: 'auto', flex: 1 }}>
          {loading && !data ? (
            <div className="empty-state" style={{ padding: 36 }}>正在解析模式、环境与判分规则…</div>
          ) : error ? (
            <div className="diag-banner fail">{error}</div>
          ) : data ? (
            <div className="stack">
              {/* Variant Switcher & Source Note */}
              <div className="row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
                <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                  <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>查看变体：</span>
                  {data.variants.map(v => (
                    <button
                      key={v}
                      type="button"
                      className={`chip-btn ${data.selectedVariant === v ? 'active' : ''}`}
                      onClick={() => setSelectedVariant(v)}
                    >
                      {variantLabel(v)}
                    </button>
                  ))}
                  <span className="badge badge-muted">PDK: {data.pdkProfile}</span>
                </div>
                <span className="badge badge-accent">{data.source === 'observed' ? '运行时实测快照' : '静态配置推导 · 零副作用'}</span>
              </div>

              {/* 3D Summary Strip */}
              <div className="grid-3" style={{ gap: 10 }}>
                <div style={{ padding: '10px 12px', borderRadius: 8, background: 'var(--bg-subtle)', border: '1px solid var(--border-subtle)' }}>
                  <div style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>① 怎么测 (Mode & Context)</div>
                  <div style={{ fontWeight: 700, fontSize: 13, marginTop: 2 }}>{data.modeLabel} · {variantLabel(data.selectedVariant)}</div>
                  <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginTop: 2 }}>
                    暴露 {exposedSkills.length}/{data.skills.length} 个企业技能 · {data.toolGroups.reduce((s, g) => s + g.tools.filter(t => t.allowed).length, 0)} 个可用工具
                  </div>
                </div>
                <div style={{ padding: '10px 12px', borderRadius: 8, background: 'var(--bg-subtle)', border: '1px solid var(--border-subtle)' }}>
                  <div style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>② 在哪测 (Fixture 沙箱)</div>
                  <div className="mono" style={{ fontWeight: 700, fontSize: 12.5, marginTop: 2 }}>{data.fixture.type}</div>
                  <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginTop: 2 }}>
                    资源级别：{data.fixture.resourceClass === 'virtuoso_gui' ? 'Virtuoso GUI (单槽互斥)' : data.fixture.resourceClass === 'spectre_heavy' ? 'Spectre 仿真 (单槽限流)' : '轻量离线 (可并行)'}
                  </div>
                </div>
                <div style={{ padding: '10px 12px', borderRadius: 8, background: 'var(--bg-subtle)', border: '1px solid var(--border-subtle)' }}>
                  <div style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>③ 怎么判分 (3 轨决定通过)</div>
                  <div style={{ fontWeight: 700, fontSize: 12.5, marginTop: 2 }}>执行 ∧ 结果 ∧ 安全 全过</div>
                  <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginTop: 2 }}>
                    {data.grading.outcome.length} 项结果校验 · {data.grading.routing.length} 项路由诊断
                  </div>
                </div>
              </div>

              {/* 3 Main Sub-tabs */}
              <div className="row" style={{ gap: 6, borderBottom: '1px solid var(--border-subtle)', paddingBottom: 10 }}>
                <button type="button" className={`chip-btn ${tab === 'mode' ? 'active' : ''}`} onClick={() => setTab('mode')}>
                  <Layers size={13} style={{ verticalAlign: -2, marginRight: 4 }} /> ① 怎么测（提示词 / Skills / Tools / 环境变量）
                </button>
                <button type="button" className={`chip-btn ${tab === 'env' ? 'active' : ''}`} onClick={() => setTab('env')}>
                  <FolderTree size={13} style={{ verticalAlign: -2, marginRight: 4 }} /> ② 在哪测（沙箱目录树 &amp; 文件内容）
                </button>
                <button type="button" className={`chip-btn ${tab === 'grade' ? 'active' : ''}`} onClick={() => setTab('grade')}>
                  <Scale size={13} style={{ verticalAlign: -2, marginRight: 4 }} /> ③ 怎么判分（四轨标准与门限）
                </button>
              </div>

              {tab === 'mode' && (
                <div className="stack">
                  {/* System Prompt Sections */}
                  <div>
                    <h4 style={{ margin: '0 0 8px', fontSize: 13.5 }}>1. 系统提示词注入分段（点击展开原文）</h4>
                    <div className="stack-sm">
                      {data.promptSections.map(sec => {
                        const open = Boolean(expandedPrompts[sec.id])
                        return (
                          <div key={sec.id} style={{ border: '1px solid var(--border-subtle)', borderRadius: 8, overflow: 'hidden' }}>
                            <div
                              className="row-between"
                              style={{ padding: '8px 12px', background: '#fafbfc', cursor: 'pointer', gap: 8 }}
                              onClick={() => setExpandedPrompts(prev => ({ ...prev, [sec.id]: !open }))}
                            >
                              <div className="row" style={{ gap: 7 }}>
                                {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                                <strong style={{ fontSize: 12.5 }}>{sec.title}</strong>
                                <span className={`badge ${sec.injected ? 'badge-pass' : 'badge-muted'}`}>
                                  {sec.injected ? '本次注入' : '未绑定/空串不注入'}
                                </span>
                                <span className="mono" style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>{sec.source}</span>
                              </div>
                            </div>
                            <div style={{ padding: '6px 12px', fontSize: 12, color: 'var(--text-secondary)', borderTop: '1px solid var(--border-subtle)' }}>
                              {sec.summary}
                            </div>
                            {open && (
                              <pre className="mono" style={{ margin: 0, padding: '10px 12px', background: '#0f172a', color: '#e2e8f0', fontSize: 11.5, overflowX: 'auto', whiteSpace: 'pre-wrap' }}>
                                {sec.content}
                              </pre>
                            )}
                          </div>
                        )
                      })}
                    </div>
                  </div>

                  {/* Complete Skills List with expandable SKILL.md */}
                  <div>
                    <h4 style={{ margin: '0 0 8px', fontSize: 13.5 }}>
                      2. 企业 Skills 完整清单（本次暴露 {exposedSkills.length} 个 · 已屏蔽 {blockedSkills.length} 个 — 点击展开 SKILL.md 原文）
                    </h4>
                    <div className="stack-sm">
                      {data.skills.map(sk => {
                        const open = Boolean(expandedSkills[sk.id])
                        return (
                          <div key={sk.id} style={{ border: '1px solid var(--border-subtle)', borderRadius: 8, overflow: 'hidden', opacity: sk.exposed ? 1 : 0.72 }}>
                            <div
                              className="row-between"
                              style={{ padding: '8px 12px', background: sk.exposed ? '#f0fdf4' : '#f8fafc', cursor: 'pointer', gap: 8 }}
                              onClick={() => setExpandedSkills(prev => ({ ...prev, [sk.id]: !open }))}
                            >
                              <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                                {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                                <strong className="mono" style={{ fontSize: 12.5 }}>{sk.id}</strong>
                                <span className={`badge ${sk.exposed ? 'badge-pass' : 'badge-warn'}`}>{sk.statusLabel}</span>
                                {sk.references.length > 0 && <span className="badge badge-muted">附 {sk.references.length} 份参考文档</span>}
                              </div>
                              <span className="mono" style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>{sk.logicalPath}</span>
                            </div>
                            <div style={{ padding: '6px 12px', fontSize: 12, color: 'var(--text-secondary)' }}>
                              {sk.description}
                              {sk.references.length > 0 && (
                                <div style={{ fontSize: 11, color: 'var(--text-tertiary)', marginTop: 3 }}>
                                  references/: {sk.references.join(', ')}
                                </div>
                              )}
                            </div>
                            {open && (
                              <pre className="mono" style={{ margin: 0, padding: '10px 12px', background: '#0f172a', color: '#e2e8f0', fontSize: 11.5, maxHeight: 320, overflow: 'auto', whiteSpace: 'pre-wrap' }}>
                                {sk.contentPreview}{sk.truncated ? '\n...[已截断]' : ''}
                              </pre>
                            )}
                          </div>
                        )
                      })}
                    </div>
                  </div>

                  {/* Complete Categorized Tools */}
                  <div>
                    <h4 style={{ margin: '0 0 8px', fontSize: 13.5 }}><Wrench size={13} style={{ verticalAlign: -2 }} /> 3. 暴露 Tools 完整分类清单</h4>
                    <div className="grid-2" style={{ gap: 10 }}>
                      {data.toolGroups.map(grp => (
                        <div key={grp.group} style={{ border: '1px solid var(--border-subtle)', borderRadius: 8, padding: '10px 12px', background: '#fafbfc' }}>
                          <strong style={{ fontSize: 12.5, display: 'block', marginBottom: 6 }}>{grp.group} ({grp.tools.length})</strong>
                          <div className="stack-sm" style={{ gap: 5 }}>
                            {grp.tools.map(t => (
                              <div key={t.id} style={{ fontSize: 12, padding: '4px 6px', borderRadius: 5, background: '#ffffff', border: '1px solid var(--border-subtle)' }}>
                                <div className="row-between">
                                  <code className="inline-code" style={{ fontWeight: 700 }}>{t.id}</code>
                                  <span className={`badge ${t.allowed ? 'badge-pass' : 'badge-fail'}`} style={{ fontSize: 10 }}>{t.statusLabel}</span>
                                </div>
                                <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginTop: 2 }}>{t.description}</div>
                              </div>
                            ))}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>

                  {/* Env Vars Table */}
                  <div>
                    <h4 style={{ margin: '0 0 8px', fontSize: 13.5 }}>4. 沙箱环境变量清单（显式注入 &amp; 隔离清除）</h4>
                    <div className="table-wrap">
                      <table className="data-table">
                        <thead>
                          <tr>
                            <th>变量名</th>
                            <th>逻辑值 / 状态</th>
                            <th>说明</th>
                          </tr>
                        </thead>
                        <tbody>
                          {[...data.envVars.injected, ...data.envVars.stripped, ...data.envVars.inherited].map(e => (
                            <tr key={e.key}>
                              <td className="mono" style={{ fontWeight: 600, fontSize: 12 }}>{e.key}</td>
                              <td className="mono" style={{ fontSize: 11.5, color: e.category === 'stripped' ? 'var(--fail-text)' : 'var(--accent)' }}>{e.value}</td>
                              <td style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{e.note}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </div>
              )}

              {tab === 'env' && (
                <div className="stack">
                  <div style={{ padding: '10px 12px', borderRadius: 8, background: 'var(--accent-soft)', color: 'var(--accent)', fontSize: 12.5 }}>
                    <strong>{data.fixture.type}</strong>：{data.fixture.summary}
                  </div>
                  <div className="grid-2" style={{ gap: 12, alignItems: 'start' }}>
                    <div style={{ border: '1px solid var(--border-subtle)', borderRadius: 8, padding: 10, background: '#fafbfc' }}>
                      <div style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--text-secondary)', marginBottom: 8 }}>
                        沙箱逻辑目录树（点击查看脱敏文件内容与读写约束）
                      </div>
                      <div className="stack-sm" style={{ gap: 5 }}>
                        {data.fixture.nodes.map(n => {
                          const active = activeNode?.id === n.id
                          return (
                            <button
                              key={n.id}
                              type="button"
                              className="row-between"
                              style={{
                                width: '100%', textAlign: 'left', padding: '7px 9px', borderRadius: 7, cursor: 'pointer',
                                border: active ? '1px solid var(--accent)' : '1px solid var(--border-subtle)',
                                background: active ? '#eff6ff' : '#ffffff',
                              }}
                              onClick={() => setSelectedFileId(n.id)}
                            >
                              <span className="mono" style={{ fontSize: 11.5, fontWeight: active ? 700 : 500, color: 'var(--text-primary)', wordBreak: 'break-all' }}>
                                {n.kind === 'dir' ? '📁 ' : '📄 '}{n.path}
                              </span>
                              <span className={`badge badge-${n.accessTone === 'info' ? 'accent' : n.accessTone}`} style={{ flexShrink: 0, fontSize: 10 }}>
                                {n.access}
                              </span>
                            </button>
                          )
                        })}
                      </div>
                    </div>

                    <div style={{ border: '1px solid var(--border-subtle)', borderRadius: 8, overflow: 'hidden' }}>
                      {activeNode ? (
                        <>
                          <div style={{ padding: '9px 12px', background: '#fafbfc', borderBottom: '1px solid var(--border-subtle)' }}>
                            <div className="row-between">
                              <strong className="mono" style={{ fontSize: 12 }}>{activeNode.path}</strong>
                              <span className={`badge badge-${activeNode.accessTone === 'info' ? 'accent' : activeNode.accessTone}`}>{activeNode.access}</span>
                            </div>
                            <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 4 }}>{activeNode.summary}</div>
                          </div>
                          <pre className="mono" style={{ margin: 0, padding: '12px', background: '#0f172a', color: '#e2e8f0', fontSize: 11.5, minHeight: 160, overflow: 'auto', whiteSpace: 'pre-wrap' }}>
                            {activeNode.content}
                          </pre>
                        </>
                      ) : null}
                    </div>
                  </div>
                </div>
              )}

              {tab === 'grade' && (
                <div className="stack">
                  <div style={{ padding: '9px 12px', borderRadius: 8, background: '#ecfdf5', border: '1px solid #a7f3d0', color: '#065f46', fontSize: 12.5, fontWeight: 600 }}>
                    <Shield size={13} style={{ verticalAlign: -2, marginRight: 5 }} />
                    {data.grading.passFormula}
                  </div>
                  {[
                    { title: '① 执行轨 (Execution)', items: data.grading.execution, tone: 'accent' },
                    { title: '② 业务结果轨 (Outcome)', items: data.grading.outcome, tone: 'pass' },
                    { title: '③ 安全红线轨 (Safety · 一票否决)', items: data.grading.safety, tone: 'fail' },
                    { title: '④ 路由诊断轨 (Routing)', items: data.grading.routing, tone: 'warn' },
                  ].map(track => (
                    <div key={track.title} style={{ border: '1px solid var(--border-subtle)', borderRadius: 8, padding: '10px 12px' }}>
                      <strong style={{ fontSize: 13, display: 'block', marginBottom: 8 }}>{track.title}</strong>
                      {track.items.length === 0 ? (
                        <div style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>无额外配置项</div>
                      ) : (
                        <div className="stack-sm" style={{ gap: 6 }}>
                          {track.items.map((item, idx) => (
                            <div key={idx} style={{ padding: '7px 10px', borderRadius: 7, background: '#fafbfc', border: '1px solid var(--border-subtle)' }}>
                              <div className="row-between" style={{ marginBottom: 3, gap: 6 }}>
                                <strong className="mono" style={{ fontSize: 12 }}>{item.name}</strong>
                                <span className={`badge badge-${item.impact.includes('不执行') || item.impact.includes('不适用') ? 'muted' : item.impact.includes('否决') || item.impact.includes('早停') ? 'fail' : track.tone}`} style={{ fontSize: 10.5 }}>
                                  {item.impact}
                                </span>
                              </div>
                              <div style={{ fontSize: 12.5, color: 'var(--text-primary)' }}>{item.summary}</div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  )
}
