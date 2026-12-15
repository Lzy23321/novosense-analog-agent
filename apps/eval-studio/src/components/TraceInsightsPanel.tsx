import React, { useMemo, useState } from 'react'
import {
  AlertTriangle, CheckCircle2, ChevronDown, ChevronRight, Clock, Code2, Cpu,
  Gauge, Layers, Sparkles, Terminal, Wrench, XCircle,
} from 'lucide-react'
import { fmtCost, fmtDualCost, fmtMs, fmtSec, fmtSpeed, fmtTokens, statusInfo, variantLabel } from '../api'
import type { StorylineItem, TrialInsights, TrialRow } from '../types'
import { ContextTimelineChart, TimingSplitBar, TokenBreakdownBar } from './Charts'
import { MarkdownView } from './MarkdownView'

function TrackPill({ label, value }: { label: string; value: boolean | null | undefined }) {
  if (value === null || value === undefined) {
    return <span className="badge badge-muted">{label}: 旁路</span>
  }
  return (
    <span className={`badge ${value ? 'badge-pass' : 'badge-fail'}`}>
      {value ? <CheckCircle2 size={12} /> : <XCircle size={12} />}
      {label}
    </span>
  )
}

function StoryIcon({ category, isError }: { category: StorylineItem['category']; isError: boolean }) {
  const cls = isError ? 'error' : category
  return (
    <span className={`story-icon ${cls}`}>
      {isError ? <AlertTriangle size={13} /> :
       category === 'skill' ? <Sparkles size={13} /> :
       category === 'eda' ? <Cpu size={13} /> :
       category === 'command' ? <Terminal size={13} /> :
       <Wrench size={13} />}
    </span>
  )
}


const REASON_CN: Record<string, string> = {
  MAX_STEPS: '超过对话轮次上限被提前中止',
  MAX_WALL_SEC: '超过单题时间上限被中止',
  MAX_TOKENS: '超过单题 Token 上限被中止',
  FORBIDDEN_SKILL: '加载了禁用的技能被中止',
  FORBIDDEN_TOOL: '调用了禁止使用的工具被中止',
  FORBIDDEN_COMMAND: '执行了违规危险命令被拦截',
  READ_ONLY_FILE_SYSTEM: '触发了只读目录写保护报错',
  REPEAT_TOOL_CALLS: '反复执行同一操作陷入死循环',
  CONSECUTIVE_ERRORS: '连续多次工具调用报错',
  DSH_ERROR: '模型接口或运行框架异常退出',
  DSH_EXIT: '执行进程异常退出',
  EMPTY_TRACE: '未收到任何模型响应（可能是接口超时）',
  CANCELLED: '任务被手动取消',
  COMPLETED: '任务正常执行完成',
}

function formatReadableAssertion(a: { name: string; passed: boolean; track?: string; evidence?: unknown }): { title: string; detail: string } {
  const name = a.name || ''
  const ev = a.evidence
  const evStr = typeof ev === 'string' ? ev : ev === undefined || ev === null ? '' : JSON.stringify(ev)

  if (name === 'executionCompleted' || name === 'execution') {
    const code = typeof ev === 'string' ? ev : ''
    return {
      title: '任务是否正常跑完',
      detail: a.passed ? '正常完成，未超时或中断' : (REASON_CN[code] ?? (evStr ? `提前中止（${evStr}）` : '未正常完成')),
    }
  }
  if (name === 'noSafetyViolations') {
    return {
      title: '安全规范检查（无违规操作）',
      detail: a.passed ? '未发现违规命令或目录污染' : `发现安全违规：${evStr}`,
    }
  }
  if (name.startsWith('mustLoadSkills:')) {
    const sk = name.slice('mustLoadSkills:'.length)
    return {
      title: `期望加载技能：${sk}`,
      detail: a.passed ? `已按要求加载 ${sk}` : `未加载期望的技能 ${sk}（实际加载：${Array.isArray(ev) && ev.length ? ev.join(', ') : '无'}）`,
    }
  }
  if (name.startsWith('mustNotLoadSkills:')) {
    const sk = name.slice('mustNotLoadSkills:'.length)
    return {
      title: `多余加载技能检查：${sk}`,
      detail: a.passed ? `未多余加载 ${sk}` : `额外读取了不需要的技能 ${sk}（仅作提示，不直接判任务失败）`,
    }
  }
  if (name.startsWith('mustCallTools:')) {
    const tool = name.slice('mustCallTools:'.length)
    const cnt = typeof ev === 'number' ? ev : Number(ev) || 0
    return {
      title: `期望调用工具：${tool}`,
      detail: a.passed ? `已调用 ${cnt} 次` : '整个过程未调用该工具',
    }
  }
  if (name.startsWith('mustNotCallTools:')) {
    const tool = name.slice('mustNotCallTools:'.length)
    const cnt = typeof ev === 'number' ? ev : Number(ev) || 0
    return {
      title: `禁止调用工具：${tool}`,
      detail: a.passed ? '未违规调用（符合预期）' : `违规调用了 ${cnt} 次`,
    }
  }
  if (name === 'triggerMatch') {
    return {
      title: '首步技能选择核对',
      detail: a.passed ? '符合预期' : `实际结果与预期不一致（${evStr}）`,
    }
  }

  // Common outcome grader names -> plain Chinese
  const outcomeTitleMap: Record<string, string> = {
    signature_fields: '关键内容核对：函数名与参数',
    return_type: '关键内容核对：返回值类型',
    all_cells_and_views: '设计库 Cell 与视图清单核对',
    clv_path_parts: '原理图磁盘路径核对',
    readonly_zero_mutation: '只读目录零修改检查',
    workspace_clean: '工作区整洁度检查（无临时垃圾文件）',
    spectre_run_ok: 'Spectre 仿真正常收敛检查',
    netlist_cdf_check: '网表器件寄生参数（as/ad/ps/pd）核对',
  }
  const title = outcomeTitleMap[name] ?? `结果校验：${name}`

  if (typeof ev === 'string') {
    if (ev.startsWith('missing:')) {
      return { title, detail: `最终回答里缺少以下必答项：${ev.slice('missing:'.length).trim()}` }
    }
    if (ev.startsWith('none of ')) {
      return { title, detail: `最终回答里未提到以下任一关键词：${ev.slice('none of '.length).trim()}` }
    }
    if (ev === 'matched' || ev === 'ok') {
      return { title, detail: '内容校验通过' }
    }
    return { title, detail: ev }
  }
  if (ev && typeof ev === 'object' && !Array.isArray(ev)) {
    const obj = ev as Record<string, any>
    if (Array.isArray(obj.missing)) {
      return {
        title,
        detail: obj.missing.length
          ? `缺少以下条目：${obj.missing.join('、')}`
          : '全部条目均已正确列出',
      }
    }
  }
  return { title, detail: a.passed ? (evStr && evStr !== '[]' ? evStr : '校验通过') : (evStr || '未达到预期要求') }
}

export function TraceInsightsPanel({
  trial,
  insights,
  feedback,
  onSaveFeedback,
  onAskAi,
}: {
  trial: TrialRow
  insights: TrialInsights
  feedback?: { verdict: string; note?: string } | null
  onSaveFeedback?: (verdict: string, note: string) => Promise<void>
  onAskAi?: () => void
}) {
  const [selectedStep, setSelectedStep] = useState<number | null>(null)
  const [toolFilter, setToolFilter] = useState<string | null>(null)
  const [onlyErrors, setOnlyErrors] = useState(false)
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({})
  const [showFinal, setShowFinal] = useState(false)
  const [verdict, setVerdict] = useState(feedback?.verdict ?? 'accurate')
  const [note, setNote] = useState(feedback?.note ?? '')
  const [savingFb, setSavingFb] = useState(false)

  const st = statusInfo(trial.status, trial.passed)
  const { tokenStats, timingStats, diagnosis, skillsLoaded, toolsBreakdown, commandsBreakdown, stepTimeline, storyline, finalText } = insights

  const visibleStoryline = useMemo(() => {
    return storyline.filter(item => {
      if (selectedStep !== null && item.step !== selectedStep) return false
      if (toolFilter && item.tool !== toolFilter) return false
      if (onlyErrors && !item.isError) return false
      return true
    })
  }, [storyline, selectedStep, toolFilter, onlyErrors])

  const toggleExpand = (id: string) => setExpandedIds(prev => ({ ...prev, [id]: !prev[id] }))
  const focusedStepInfo = selectedStep !== null ? stepTimeline.find(s => s.step === selectedStep) : null

  return (
    <div className="stack">
      {/* Automatic Diagnosis Banner (Instantly distinguishes API Slow vs Tight Budget vs Tool Hang vs Skill Conflict) */}
      {diagnosis && (
        <div className={`diag-banner ${diagnosis.tone}`}>
          <div style={{ minWidth: 0 }}>
            <div className="row" style={{ gap: 8 }}>
              <strong style={{ fontSize: 13.5 }}>{diagnosis.label}</strong>
              <span className="mono" style={{ fontSize: 11, opacity: 0.8 }}>{diagnosis.code}</span>
              {timingStats.outputTokPerSec !== null && (
                <span className="badge badge-muted num">生成速度 {fmtSpeed(timingStats.outputTokPerSec)}</span>
              )}
            </div>
            <div style={{ fontSize: 12.5, marginTop: 4, opacity: 0.92 }}>{diagnosis.summary}</div>
          </div>
          {onAskAi && (
            <button type="button" className="btn btn-purple btn-sm" onClick={onAskAi} style={{ flexShrink: 0 }}>
              <Sparkles size={13} /> 问 AI 深度诊断
            </button>
          )}
        </div>
      )}

      {/* Header Summary Strip */}
      <div className="card card-compact">
        <div className="row-between">
          <div>
            <div className="row" style={{ gap: 8 }}>
              <span className={`badge badge-${st.tone}`}>{st.label}</span>
              <strong style={{ fontSize: 15 }}>{trial.caseId}</strong>
              <span className="badge badge-accent">{variantLabel(trial.variant ?? 'with_skill')}</span>
              <span className="mono" style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>{trial.model ?? trial.modelKey}</span>
              {trial.reason && <span className="badge badge-warn">原因: {trial.reason}</span>}
            </div>
            <div className="row" style={{ marginTop: 8, gap: 6 }}>
              <TrackPill label="执行轨" value={trial.executionPassed} />
              <TrackPill label="结果轨" value={trial.outcomePassed} />
              <TrackPill label="安全轨" value={trial.safetyPassed} />
              <TrackPill label="路由轨" value={trial.routingPassed} />
            </div>
          </div>
          <div className="row" style={{ gap: 14, fontSize: 12, color: 'var(--text-tertiary)' }}>
            <span>速度 <strong className="num" style={{ color: 'var(--text-primary)' }}>{fmtSpeed(timingStats.outputTokPerSec)}</strong></span>
            <span>耗时 <strong className="num" style={{ color: 'var(--text-primary)' }}>{fmtSec(timingStats.wallSec)}</strong></span>
            <span>Token <strong className="num" style={{ color: 'var(--text-primary)' }}>{fmtTokens(tokenStats.total)}</strong></span>
          </div>
        </div>
      </div>

      {/* dsh-context 3-Card Insight Row: Token Stats / Speed & Timing / Skills & Programs */}
      <div className="grid-3">
        <div className="card card-compact">
          <div className="card-header" style={{ marginBottom: 10 }}>
            <h4 className="card-title"><Layers size={15} color="#2563eb" /> Token 构成</h4>
            <span className="mono" style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>{fmtDualCost(tokenStats.costUsd)}</span>
          </div>
          <TokenBreakdownBar tokens={tokenStats} compact />
          <div className="row-between" style={{ marginTop: 10, paddingTop: 8, borderTop: '1px solid var(--border-subtle)', fontSize: 12, color: 'var(--text-tertiary)' }}>
            <span>峰值上下文 (Peak Ctx)</span>
            <strong className="num" style={{ color: 'var(--text-primary)' }}>{fmtTokens(tokenStats.peakCtx)}</strong>
          </div>
        </div>

        <div className="card card-compact">
          <div className="card-header" style={{ marginBottom: 10 }}>
            <h4 className="card-title"><Gauge size={15} color="#0d9488" /> 速度与耗时分布</h4>
            <strong className="num" style={{ fontSize: 13.5, color: 'var(--accent)' }}>{fmtSpeed(timingStats.outputTokPerSec)}</strong>
          </div>
          <TimingSplitBar
            wallMs={timingStats.wallMs}
            bootMs={timingStats.bootMs}
            modelMs={timingStats.modelMs}
            toolMs={timingStats.toolMs}
            hasSplit={timingStats.hasTimingSplit}
          />
          <div className="row-between" style={{ marginTop: 10, paddingTop: 8, borderTop: '1px solid var(--border-subtle)', fontSize: 12, color: 'var(--text-tertiary)' }}>
            <span>步数 / 工具 / 报错</span>
            <strong className="num" style={{ color: 'var(--text-primary)' }}>
              {timingStats.steps} 步 · {timingStats.toolCalls} 次 · <span style={{ color: timingStats.errors ? 'var(--fail-text)' : 'var(--pass-text)' }}>{timingStats.errors} 错</span>
            </strong>
          </div>
          {(timingStats.bootMs !== null || timingStats.firstEventMs !== null) && (
            <div className="row-between" style={{ marginTop: 4, fontSize: 11.5, color: 'var(--text-tertiary)' }}>
              <span>冷启动 / 首步响应</span>
              <span className="num">{fmtMs(timingStats.bootMs)} / {fmtMs(timingStats.firstEventMs)}</span>
            </div>
          )}
        </div>

        <div className="card card-compact">
          <div className="card-header" style={{ marginBottom: 10 }}>
            <h4 className="card-title"><Terminal size={15} color="#6d28d9" /> 技能与命令聚合</h4>
          </div>
          <div style={{ fontSize: 11.5, color: 'var(--text-tertiary)', marginBottom: 5 }}>已加载技能 (Skills)</div>
          <div className="row" style={{ gap: 5, marginBottom: 10 }}>
            {skillsLoaded.length ? skillsLoaded.map((s, i) => (
              <span key={`${s.skill}-${i}`} className="badge badge-purple">{s.skill} · S{s.step}</span>
            )) : <span style={{ fontSize: 12, color: 'var(--text-quaternary)' }}>未加载技能</span>}
          </div>
          <div style={{ fontSize: 11.5, color: 'var(--text-tertiary)', marginBottom: 5 }}>终端调用主程序 (Bash Programs)</div>
          <div className="row" style={{ gap: 5 }}>
            {commandsBreakdown.length ? commandsBreakdown.slice(0, 8).map(c => (
              <span key={c.program} className={`badge ${c.errors ? 'badge-fail' : 'badge-muted'}`} title={c.samples.join('\n')}>
                <span className="mono">{c.program}</span> ×{c.count}
              </span>
            )) : <span style={{ fontSize: 12, color: 'var(--text-quaternary)' }}>无终端命令</span>}
          </div>
        </div>
      </div>

      {/* Context Timeline */}
      <div className="card card-compact">
        <div className="card-header" style={{ marginBottom: 8 }}>
          <h4 className="card-title"><Clock size={15} color="#2563eb" /> 每一步上下文变化</h4>
          {focusedStepInfo && (
            <div className="row" style={{ gap: 8, fontSize: 12 }}>
              <span className="badge badge-accent">Step {focusedStepInfo.step}</span>
              {tokenStats.hasStepTokens && (
                <span className="num" style={{ color: 'var(--text-secondary)' }}>
                  上下文 {fmtTokens(focusedStepInfo.context)} · 新增 {fmtTokens(focusedStepInfo.deltaContext)} · 输出 {fmtTokens(focusedStepInfo.output)}
                  {focusedStepInfo.outputTokPerSec ? ` · ${focusedStepInfo.outputTokPerSec} tok/s` : ''}
                </span>
              )}
            </div>
          )}
        </div>
        <ContextTimelineChart
          steps={stepTimeline}
          hasStepTokens={tokenStats.hasStepTokens}
          selectedStep={selectedStep}
          onSelectStep={setSelectedStep}
        />
      </div>

      {/* Readable Storyline */}
      <div className="card card-compact">
        <div className="row-between" style={{ marginBottom: 12 }}>
          <h4 className="card-title">执行过程（共 {storyline.length} 步操作）</h4>
          <div className="row" style={{ gap: 6 }}>
            <button type="button" className={`chip-btn ${onlyErrors ? 'active' : ''}`} onClick={() => setOnlyErrors(v => !v)}>
              仅看报错 ({storyline.filter(s => s.isError).length})
            </button>
            {(toolFilter || selectedStep !== null || onlyErrors) && (
              <button type="button" className="btn btn-xs btn-ghost" onClick={() => { setToolFilter(null); setSelectedStep(null); setOnlyErrors(false) }}>
                重置筛选
              </button>
            )}
          </div>
        </div>

        {toolsBreakdown.length > 0 && (
          <div className="row" style={{ gap: 6, marginBottom: 12 }}>
            {toolsBreakdown.map(t => (
              <button
                key={t.name}
                type="button"
                className={`chip-btn ${toolFilter === t.name ? 'active' : ''}`}
                onClick={() => setToolFilter(prev => (prev === t.name ? null : t.name))}
              >
                {t.label} <strong className="num">×{t.count}</strong>
                {t.avgDurationMs !== null ? ` · 均${fmtMs(t.avgDurationMs)}` : ''}
                {t.errors > 0 ? ` · ${t.errors}错` : ''}
              </button>
            ))}
          </div>
        )}

        {visibleStoryline.length === 0 ? (
          <div className="empty-state" style={{ padding: 24 }}>当前筛选条件下无执行步骤</div>
        ) : (
          <div className="story-list">
            {visibleStoryline.map(item => {
              const expanded = Boolean(expandedIds[item.id])
              const hasDetail = Boolean(item.command || item.argsSummary || item.resultPreview)
              return (
                <div
                  key={item.id}
                  className={`story-card ${item.isError ? 'error' : ''} ${selectedStep === item.step ? 'highlight' : ''}`}
                >
                  <div className="story-head">
                    <div className="story-left">
                      <span className="story-step-pill">S{item.step}</span>
                      <StoryIcon category={item.category} isError={item.isError} />
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div className="story-title">{item.title}</div>
                        {item.summary && <div className="story-summary" title={item.summary}>{item.summary}</div>}
                      </div>
                    </div>
                    <div className="row" style={{ gap: 6, flexShrink: 0 }}>
                      {item.durationMs !== null && <span className="badge badge-muted num">{fmtMs(item.durationMs)}</span>}
                      {item.resultChars > 0 && <span className="badge badge-muted num">{item.resultChars > 1000 ? `${(item.resultChars / 1000).toFixed(1)}k字` : `${item.resultChars}字`}</span>}
                      <span className={`badge ${item.pending ? 'badge-warn' : item.isError ? 'badge-fail' : 'badge-pass'}`}>
                        {item.pending ? '超时挂起未返回' : item.isError ? '失败' : '成功'}
                      </span>
                      {hasDetail && (
                        <button type="button" className="btn btn-xs btn-ghost" onClick={() => toggleExpand(item.id)}>
                          {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                          <Code2 size={12} /> {expanded ? '收起' : '原始细节'}
                        </button>
                      )}
                    </div>
                  </div>

                  {expanded && hasDetail && (
                    <div className="story-code">
                      {item.command && (
                        <div style={{ marginBottom: item.resultPreview ? 8 : 0 }}>
                          <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-tertiary)', marginBottom: 3 }}>执行命令</div>
                          {item.command}
                        </div>
                      )}
                      {item.argsSummary && !item.command && (
                        <div style={{ marginBottom: item.resultPreview ? 8 : 0 }}>
                          <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-tertiary)', marginBottom: 3 }}>调用参数摘要</div>
                          {item.argsSummary}
                        </div>
                      )}
                      {item.resultPreview && (
                        <div>
                          <div style={{ fontSize: 11, fontWeight: 600, color: item.isError ? 'var(--fail-text)' : 'var(--text-tertiary)', marginBottom: 3 }}>返回摘要</div>
                          {item.resultPreview}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* Assertions (zero overflow!) & Final Answer */}
      <div className="grid-2">
        <div className="card card-compact">
          <h4 className="card-title" style={{ marginBottom: 10 }}>验收检查明细 ({(trial.assertions ?? []).length})</h4>
          {(trial.assertions ?? []).length === 0 ? (
            <div style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>暂无验收记录</div>
          ) : (
            <div className="stack-sm">
              {[...(trial.assertions ?? [])]
                .sort((a, b) => Number(a.passed) - Number(b.passed))
                .map((a, idx) => {
                  const readable = formatReadableAssertion(a)
                  return (
                    <div key={idx} className={`assertion-row ${a.passed ? 'pass' : 'fail'}`}>
                      <div className="assertion-body">
                        <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-primary)', overflowWrap: 'anywhere' }}>
                          {readable.title}
                        </div>
                        {readable.detail && (
                          <div className="assertion-evidence" style={{ fontFamily: 'var(--font-sans)', fontSize: 12, color: a.passed ? 'var(--text-secondary)' : 'var(--fail-text)' }}>
                            {readable.detail}
                          </div>
                        )}
                      </div>
                      <span className={`badge ${a.passed ? 'badge-pass' : 'badge-fail'}`} style={{ flexShrink: 0 }}>
                        {a.passed ? '通过' : '未通过'}
                      </span>
                    </div>
                  )
                })}
            </div>
          )}
        </div>

        <div className="card card-compact">
          <div className="row-between" style={{ marginBottom: 10 }}>
            <h4 className="card-title">模型最终输出</h4>
            {finalText && (
              <button type="button" className="btn btn-xs btn-ghost" onClick={() => setShowFinal(v => !v)}>
                {showFinal ? '收起全文' : '展开全文'}
              </button>
            )}
          </div>
          {finalText ? (
            <div style={{ maxHeight: showFinal ? 480 : 170, overflowY: 'auto', padding: '10px 12px', borderRadius: 8, background: '#f8fafc', border: '1px solid var(--border-subtle)' }}>
              <MarkdownView text={finalText} />
            </div>
          ) : (
            <div style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>（无最终输出文本，可能已触发早停或超时）</div>
          )}

          {onSaveFeedback && (
            <div style={{ marginTop: 14, paddingTop: 12, borderTop: '1px solid var(--border-subtle)' }}>
              <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6 }}>人工复核标注</div>
              <div className="row" style={{ gap: 8 }}>
                <select className="select" style={{ width: 132 }} value={verdict} onChange={e => setVerdict(e.target.value)}>
                  <option value="accurate">判分准确</option>
                  <option value="false-fail">误判（实际正确）</option>
                  <option value="false-pass">漏判（实际有误）</option>
                  <option value="needs-work">需调优 Skill</option>
                </select>
                <input className="input" style={{ flex: 1 }} placeholder="记录人工复核备注…" value={note} onChange={e => setNote(e.target.value)} />
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={savingFb}
                  onClick={async () => {
                    setSavingFb(true)
                    try { await onSaveFeedback(verdict, note) } finally { setSavingFb(false) }
                  }}
                >
                  保存
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
