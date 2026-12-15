import React, { useEffect, useRef, useState } from 'react'
import { BookmarkPlus, MessageSquarePlus, Send, Sparkles, Square, X } from 'lucide-react'
import { api, fmtMs } from '../api'
import type { AnalysisScope, ChatThread, ModelOption } from '../types'
import { MarkdownView } from './MarkdownView'

const QUICK_PROMPTS_RUN = [
  '用 3 句大白话总结这次测得怎么样：挂掉的题主要是模型不会、接口太慢，还是超时时间设太短？',
  '看看哪几道题最耗 Token 和时间，具体卡在哪个工具或步骤上？',
  '把这次没通过的题逐个讲清楚原因，按优先级告诉我先改哪几项最划算。',
]

const QUICK_PROMPTS_TRIAL = [
  '这道题为什么耗时这么长或超时了？是接口响应慢、时间上限太紧，还是某条命令卡住了？',
  '结合每一步操作，用大白话告诉我这道题挂在模型、技能文档还是题目本身？',
  '直接给出这道题的具体修改建议。',
]

const QUICK_PROMPTS_GROUP = [
  '对比这一组里不同模型或不同轮次的执行轨迹，用大白话总结为什么有的过、有的没过？',
  '这一组里消耗最多 Token 或最慢的试跑具体卡在哪条命令或步骤上？',
  '针对这一组暴露的问题，按优先级给 2–3 条最直接的优化建议。',
]

function scopeKeyOf(s: AnalysisScope): string {
  switch (s.kind) {
    case 'run': return 'run'
    case 'case': return `case:${s.caseId}`
    case 'model': return s.variant ? `model:${s.model}::${s.variant}` : `model:${s.model}`
    case 'group': return `group:${s.caseId}::${s.model}::${s.variant}`
    case 'trial': return `trial:${s.trialId}`
  }
}

function pickDefaultAiModel(models: ModelOption[]): string {
  const v41 = models.find(m => /v4\.1[-_]?flash/i.test(m.modelKey) || /v4\.1[-_]?flash/i.test(m.name ?? ''))
  if (v41) return v41.modelKey
  const flash = models.find(m => /flash/i.test(m.modelKey) || /flash/i.test(m.name ?? ''))
  return flash?.modelKey ?? models[0]?.modelKey ?? ''
}

const WIDTH_KEY = 'ns-eval-chat-width'

export function AiChatDrawer({
  runId,
  runTitle,
  analysisScope,
  scopeLabel,
  onChangeScope,
  focusedTrialId,
  models,
  onClose,
  onUseAsSummary,
  notify,
}: {
  runId: string
  runTitle: string
  analysisScope: AnalysisScope
  scopeLabel?: string
  onChangeScope?: (next: AnalysisScope) => void
  focusedTrialId: string | null
  models: ModelOption[]
  onClose: () => void
  onUseAsSummary?: (markdown: string) => void
  notify: (msg: string, isError?: boolean) => void
}) {
  const [width, setWidth] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem(WIDTH_KEY))
      return Number.isFinite(saved) && saved >= 320 && saved <= 1040 ? saved : 440
    } catch {
      return 420
    }
  })
  const [dragging, setDragging] = useState(false)

  const [threads, setThreads] = useState<ChatThread[]>([])
  const [activeChatId, setActiveChatId] = useState<string | null>(null)
  const [showAllThreads, setShowAllThreads] = useState(false)
  const currentScopeKey = scopeKeyOf(analysisScope)
  const [selectedModel, setSelectedModel] = useState<string>(() => pickDefaultAiModel(models))
  const [input, setInput] = useState('')

  // Streaming state
  const [streaming, setStreaming] = useState(false)
  const [streamStatus, setStreamStatus] = useState('')
  const [streamThinking, setStreamThinking] = useState('')
  const [streamText, setStreamText] = useState('')
  const [pendingQuestion, setPendingQuestion] = useState('')
  const [showThinking, setShowThinking] = useState(false)
  const [autoFollow, setAutoFollow] = useState(true)

  const abortRef = useRef<AbortController | null>(null)
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const textBufferRef = useRef('')
  const rafRef = useRef<number | null>(null)

  useEffect(() => {
    if (!selectedModel && models.length) setSelectedModel(pickDefaultAiModel(models))
  }, [models, selectedModel])

  useEffect(() => {
    abortRef.current?.abort()
    let cancelled = false
    api.chats(runId)
      .then(({ chats }) => {
        if (cancelled) return
        setThreads(chats)
        const matching = chats.find(c => (c.scopeKey ?? (c.trialId ? `trial:${c.trialId}` : 'run')) === currentScopeKey)
        setActiveChatId(matching?.chatId ?? null)
      })
      .catch(err => { if (!cancelled) notify(err.message, true) })
    return () => {
      cancelled = true
      abortRef.current?.abort()
    }
  }, [runId])

  // Switch active thread cleanly when analysisScope changes so we never reuse a thread bound to another scope
  useEffect(() => {
    setActiveChatId(prev => {
      const cur = threads.find(t => t.chatId === prev)
      const curKey = cur ? (cur.scopeKey ?? (cur.trialId ? `trial:${cur.trialId}` : 'run')) : null
      if (curKey === currentScopeKey) return prev
      const match = threads.find(t => (t.scopeKey ?? (t.trialId ? `trial:${t.trialId}` : 'run')) === currentScopeKey)
      return match?.chatId ?? null
    })
  }, [currentScopeKey, threads])

  // Keyboard Esc stops active generation without closing drawer
  useEffect(() => {
    if (!streaming) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        stopStreaming()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [streaming])

  // Drag-to-resize horizontal width
  const startResize = (e: React.MouseEvent) => {
    e.preventDefault()
    const startX = e.clientX
    const startW = width
    let latestW = startW
    setDragging(true)
    const onMove = (ev: MouseEvent) => {
      const maxW = Math.min(1040, Math.round(window.innerWidth * 0.72))
      latestW = Math.max(320, Math.min(maxW, startW + (startX - ev.clientX)))
      setWidth(latestW)
    }
    const onUp = () => {
      setDragging(false)
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      try { localStorage.setItem(WIDTH_KEY, String(latestW)) } catch { /* ignore */ }
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  useEffect(() => {
    if (!dragging) {
      try { localStorage.setItem(WIDTH_KEY, String(width)) } catch { /* ignore */ }
    }
  }, [dragging, width])

  const activeThread = threads.find(t => t.chatId === activeChatId) ?? null

  useEffect(() => {
    if (autoFollow && bodyRef.current) {
      bodyRef.current.scrollTop = bodyRef.current.scrollHeight
    }
  }, [activeThread?.messages.length, streamText, streamStatus, autoFollow])

  const handleScroll = () => {
    const el = bodyRef.current
    if (!el) return
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48
    setAutoFollow(nearBottom)
  }

  const stopStreaming = () => {
    abortRef.current?.abort()
  }

  const ask = async (questionText: string) => {
    const q = questionText.trim()
    if (!q || streaming) return
    const controller = new AbortController()
    abortRef.current = controller
    setStreaming(true)
    setPendingQuestion(q)
    setStreamStatus('正在读取评测证据与诊断数据…')
    setStreamThinking('')
    setStreamText('')
    textBufferRef.current = ''
    setAutoFollow(true)
    setInput('')

    const flushDelta = () => {
      rafRef.current = null
      setStreamText(textBufferRef.current)
    }

    try {
      await api.streamChat(
        runId,
        {
          chatId: activeChatId,
          question: q,
          model: selectedModel || undefined,
          scope: analysisScope,
          trialId: analysisScope.kind === 'trial' ? analysisScope.trialId : null,
        },
        {
          onStatus: text => setStreamStatus(text),
          onThinking: chunk => setStreamThinking(prev => (prev + chunk).slice(-4000)),
          onDelta: chunk => {
            setStreamStatus('')
            textBufferRef.current += chunk
            if (rafRef.current === null) rafRef.current = requestAnimationFrame(flushDelta)
          },
          onDone: (updated, wasAborted) => {
            if (rafRef.current !== null) {
              cancelAnimationFrame(rafRef.current)
              rafRef.current = null
            }
            if (updated?.chatId && updated.messages?.length) {
              setThreads(prev => [updated, ...prev.filter(t => t.chatId !== updated.chatId)])
              setActiveChatId(updated.chatId)
            }
            if (wasAborted) notify('已停止生成并保留已输出内容')
          },
        },
        controller.signal,
      )
    } catch (err: any) {
      if (err?.name === 'AbortError') {
        // Keep partially streamed text visible if backend didn't emit final thread
        const partial = textBufferRef.current.trim()
        if (partial) {
          const fallback: ChatThread = activeThread
            ? {
                ...activeThread,
                messages: [
                  ...activeThread.messages,
                  { role: 'user', content: q, timestamp: new Date().toISOString() },
                  { role: 'assistant', content: partial, model: selectedModel, aborted: true, timestamp: new Date().toISOString() },
                ],
              }
            : {
                chatId: `local-${Date.now()}`,
                runId,
                trialId: analysisScope.kind === 'trial' ? analysisScope.trialId : null,
                scope: analysisScope,
                scopeKey: currentScopeKey,
                scopeLabel: scopeLabel ?? runTitle,
                title: q.slice(0, 40),
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
                model: selectedModel,
                messages: [
                  { role: 'user', content: q, timestamp: new Date().toISOString() },
                  { role: 'assistant', content: partial, model: selectedModel, aborted: true, timestamp: new Date().toISOString() },
                ],
              }
          setThreads(prev => [fallback, ...prev.filter(t => t.chatId !== fallback.chatId)])
          setActiveChatId(fallback.chatId)
        }
        notify('已手动停止生成')
      } else {
        notify(err?.message || 'AI 问答调用失败', true)
        setInput(q)
      }
    } finally {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current)
        rafRef.current = null
      }
      abortRef.current = null
      setStreaming(false)
      setPendingQuestion('')
      setStreamStatus('')
      setStreamText('')
      setStreamThinking('')
    }
  }

  const scopedThreads = threads.filter(t => (t.scopeKey ?? (t.trialId ? `trial:${t.trialId}` : 'run')) === currentScopeKey)
  const visibleThreads = showAllThreads ? threads : scopedThreads
  const quickPrompts = analysisScope.kind === 'trial'
    ? QUICK_PROMPTS_TRIAL
    : analysisScope.kind === 'run'
      ? QUICK_PROMPTS_RUN
      : QUICK_PROMPTS_GROUP

  return (
    <div className="chat-wrap" style={{ width }}>
      <div
        className={`chat-resizer ${dragging ? 'dragging' : ''}`}
        title="按住左右拖动调整宽度 · 双击复位"
        onMouseDown={startResize}
        onDoubleClick={() => setWidth(420)}
      />
      <aside className="chat-panel">
        <div className="chat-header">
          <div className="row-between">
            <div className="row" style={{ gap: 7 }}>
              <Sparkles size={15} color="#6d28d9" />
              <strong style={{ fontSize: 13.5 }}>AI 评测分析助手</strong>
            </div>
            <div className="row" style={{ gap: 4 }}>
              <button type="button" className="btn btn-xs btn-ghost" disabled={streaming} onClick={() => setActiveChatId(null)}>
                <MessageSquarePlus size={13} /> 新对话
              </button>
              <button type="button" className="btn btn-xs btn-ghost" onClick={onClose}>
                <X size={14} />
              </button>
            </div>
          </div>

          {/* Persistent Scope & Model Selector */}
          <div className="chat-scope-bar">
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={scopeLabel || runTitle}>
              作用域：<strong>{analysisScope.kind === 'run' ? runTitle : (scopeLabel || currentScopeKey)}</strong>
            </span>
            <div className="row" style={{ gap: 4, flexShrink: 0 }}>
              <button
                type="button"
                className={`chip-btn ${analysisScope.kind === 'run' ? 'active' : ''}`}
                style={{ padding: '2px 7px', fontSize: 11 }}
                onClick={() => onChangeScope?.({ kind: 'run' })}
              >
                整批
              </button>
              {focusedTrialId && (
                <button
                  type="button"
                  className={`chip-btn ${analysisScope.kind === 'trial' ? 'active' : ''}`}
                  style={{ padding: '2px 7px', fontSize: 11 }}
                  onClick={() => onChangeScope?.({ kind: 'trial', trialId: focusedTrialId })}
                >
                  单轨
                </button>
              )}
            </div>
          </div>

          <div className="row" style={{ marginTop: 7, gap: 6 }}>
            {models.length > 0 && (
              <select
                className="select"
                style={{ flex: 1, padding: '4px 8px', fontSize: 11.5 }}
                value={selectedModel}
                disabled={streaming}
                onChange={e => setSelectedModel(e.target.value)}
              >
                {models.map(m => <option key={m.modelKey} value={m.modelKey}>{m.name || m.modelKey}</option>)}
              </select>
            )}
            <button
              type="button"
              className={`chip-btn ${showAllThreads ? 'active' : ''}`}
              style={{ padding: '3px 7px', fontSize: 11, flexShrink: 0 }}
              title="切换仅看当前作用域会话 / 全部历史对话"
              onClick={() => setShowAllThreads(v => !v)}
            >
              {showAllThreads ? `全部(${threads.length})` : `本组(${scopedThreads.length})`}
            </button>
            {visibleThreads.length > 0 && (
              <select
                className="select"
                style={{ width: 135, padding: '4px 8px', fontSize: 11.5 }}
                value={activeChatId ?? ''}
                disabled={streaming}
                onChange={e => {
                  const id = e.target.value || null
                  setActiveChatId(id)
                  const picked = threads.find(t => t.chatId === id)
                  if (picked?.scope && onChangeScope) onChangeScope(picked.scope)
                }}
              >
                <option value="">＋ 新会话</option>
                {visibleThreads.map(t => (
                  <option key={t.chatId} value={t.chatId}>
                    {showAllThreads && t.scopeLabel ? `[${t.scopeLabel.slice(0, 8)}] ` : ''}{t.title.slice(0, 14)}
                  </option>
                ))}
              </select>
            )}
          </div>
        </div>

        <div className="chat-body" ref={bodyRef} onScroll={handleScroll}>
          {(!activeThread || activeThread.messages.length === 0) && !streaming ? (
            <div className="stack-sm">
              <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', background: '#f8fafc', border: '1px solid var(--border-subtle)', borderRadius: 9, padding: 12 }}>
                已自动载入当前作用域（{analysisScope.kind === 'run' ? '整批汇总与分层抽样轨迹' : (scopeLabel || currentScopeKey)}）的精简结构化证据，严防上下文塞爆。左边缘可拖拽调宽。
              </div>
              <div className="stack-sm">
                {quickPrompts.map(q => (
                  <button key={q} type="button" className="chip-btn" style={{ textAlign: 'left', padding: '8px 10px', lineHeight: 1.45 }} onClick={() => ask(q)}>
                    {q}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <>
              {(activeThread?.messages ?? []).map((msg, idx) => (
                <div key={idx} className={`chat-bubble ${msg.role}`}>
                  {msg.role === 'user' ? (
                    <div>{msg.content}</div>
                  ) : (
                    <div>
                      <MarkdownView text={msg.content} />
                      <div className="row-between" style={{ marginTop: 8, paddingTop: 6, borderTop: '1px solid var(--border-subtle)', fontSize: 11, color: 'var(--text-tertiary)' }}>
                        <span>
                          {msg.model ?? ''}{msg.elapsedMs ? ` · ${fmtMs(msg.elapsedMs)}` : ''}
                          {msg.aborted ? ' · 已手动停止' : ''}
                        </span>
                        {onUseAsSummary && (
                          <button type="button" className="btn btn-xs btn-ghost" onClick={() => onUseAsSummary(msg.content)}>
                            <BookmarkPlus size={12} /> 沉淀到发布快照
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              ))}

              {streaming && (
                <>
                  {pendingQuestion && <div className="chat-bubble user">{pendingQuestion}</div>}
                  <div className="chat-bubble assistant">
                    {streamStatus && (
                      <div style={{ fontSize: 12, color: 'var(--accent)', marginBottom: streamText || streamThinking ? 8 : 0 }}>
                        ● {streamStatus}
                      </div>
                    )}
                    {streamThinking && (
                      <div style={{ marginBottom: 8 }}>
                        <button type="button" className="btn btn-xs btn-ghost" onClick={() => setShowThinking(v => !v)}>
                          {showThinking ? '收起思考过程' : `思考中 (${streamThinking.length} 字)`}
                        </button>
                        {showThinking && (
                          <pre className="story-code" style={{ maxHeight: 140, marginTop: 4 }}>{streamThinking}</pre>
                        )}
                      </div>
                    )}
                    {streamText ? <MarkdownView text={streamText} /> : !streamStatus && <span style={{ color: 'var(--text-tertiary)' }}>等待首个 Token 返回…</span>}
                  </div>
                </>
              )}
            </>
          )}
        </div>

        <div className="chat-footer">
          {!autoFollow && streaming && (
            <div style={{ marginBottom: 6, textAlign: 'center' }}>
              <button
                type="button"
                className="chip-btn"
                onClick={() => {
                  setAutoFollow(true)
                  if (bodyRef.current) bodyRef.current.scrollTop = bodyRef.current.scrollHeight
                }}
              >
                ↓ 有新输出，回到底部
              </button>
            </div>
          )}
          <div className="row" style={{ gap: 6, alignItems: 'flex-end' }}>
            <textarea
              className="textarea"
              style={{ minHeight: 50, maxHeight: 130, flex: 1 }}
              placeholder={streaming ? '正在流式生成，按 Esc 或点击停止按钮中断…' : '追问任意问题（Enter 发送，Shift+Enter 换行）'}
              value={input}
              disabled={streaming}
              onChange={e => setInput(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault()
                  ask(input)
                }
              }}
            />
            {streaming ? (
              <button
                type="button"
                className="btn btn-stop"
                style={{ height: 50, padding: '0 13px' }}
                title="停止生成 (Esc)"
                onClick={stopStreaming}
              >
                <Square size={14} /> 停止
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-primary"
                style={{ height: 50, padding: '0 13px' }}
                disabled={!input.trim()}
                onClick={() => ask(input)}
              >
                <Send size={14} />
              </button>
            )}
          </div>
        </div>
      </aside>
    </div>
  )
}
