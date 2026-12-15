import type {
  AnalysisScope, BankMeta, CaseBank, CaseItem, ChatThread, ContextPreviewResponse, MetricsSpec, ModelOption, PricingConfig, PricingResponse,
  ReleaseMeta, ReleaseSnapshot, RunAnalytics, RunDetailResponse, RunSummaryItem, TrialInsights, TrialRow,
} from './types'

const HEADERS: Record<string, string> = {
  'X-Requested-With': 'novosense-eval-web',
}

async function req<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      ...HEADERS,
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
  })
  const text = await res.text()
  let data: any = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    data = text
  }
  if (!res.ok) {
    throw new Error(data?.error || `请求失败 (${res.status})`)
  }
  return data as T
}

export interface StreamChatCallbacks {
  onMeta?: (data: { chatId: string; model?: string }) => void
  onStatus?: (text: string) => void
  onThinking?: (text: string) => void
  onDelta?: (text: string) => void
  onDone?: (thread: ChatThread, aborted: boolean) => void
}

export const api = {
  health: () => req<{ status: string; gitSha: string; caseCount: number; runCount: number; activeCount: number }>('/api/health'),
  models: () => req<{ models: ModelOption[] }>('/api/models'),
  banks: () => req<{ banks: BankMeta[] }>('/api/banks'),
  metricsSpec: () => req<MetricsSpec>('/api/metrics-spec'),
  pricing: () => req<PricingResponse>('/api/pricing'),
  contextPreview: (body: {
    bank?: string
    caseId?: string | null
    caseDraft?: Partial<CaseItem> | null
    mode: string
    variant?: string | null
    pdk?: string
    customSkills?: string[] | null
    customTools?: string[] | null
    customFixture?: string | null
  }) => req<ContextPreviewResponse>('/api/context-preview', { method: 'POST', body: JSON.stringify(body) }),
  savePricing: (config: PricingConfig) =>
    req<PricingResponse>('/api/pricing', { method: 'PUT', body: JSON.stringify(config) }),

  cases: (bank = 'default') => req<CaseBank>(`/api/cases?bank=${encodeURIComponent(bank)}`),
  saveBank: (bank: string, payload: CaseBank) =>
    req<CaseBank>(`/api/cases?bank=${encodeURIComponent(bank)}`, { method: 'PUT', body: JSON.stringify(payload) }),
  createCase: (bank: string, item: CaseItem) =>
    req<CaseItem>(`/api/cases?bank=${encodeURIComponent(bank)}`, { method: 'POST', body: JSON.stringify(item) }),
  updateCase: (bank: string, id: string, item: Partial<CaseItem>) =>
    req<CaseItem>(`/api/cases/${encodeURIComponent(id)}?bank=${encodeURIComponent(bank)}`, { method: 'PUT', body: JSON.stringify(item) }),
  deleteCase: (bank: string, id: string) =>
    req<{ deleted: string }>(`/api/cases/${encodeURIComponent(id)}?bank=${encodeURIComponent(bank)}`, { method: 'DELETE' }),

  runs: () => req<{ runs: RunSummaryItem[] }>('/api/runs'),
  runDetail: (id: string) => req<RunDetailResponse>(`/api/runs/${encodeURIComponent(id)}`),
  runDetailLite: (id: string) => req<RunDetailResponse>(`/api/runs/${encodeURIComponent(id)}?lite=1`),
  runAnalytics: (id: string) => req<RunAnalytics>(`/api/runs/${encodeURIComponent(id)}/analytics`),
  renameRun: (id: string, customName: string) =>
    req<{ runId: string; displayName: string; customName: string | null }>(`/api/runs/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ customName }),
    }),
  deleteRun: (id: string) =>
    req<{ deleted: boolean; runId: string }>(`/api/runs/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  trialDetail: (runId: string, trialId: string) =>
    req<{ runId: string; trialId: string; trial: TrialRow; insights: TrialInsights; events: any[]; finalText: string }>(`/api/runs/${encodeURIComponent(runId)}/trials/${encodeURIComponent(trialId)}`),
  startRun: (body: {
    bank?: string
    mode: string
    caseIds: string[]
    models: Array<{ modelKey: string; tier: 'frontier' | 'lightweight' }>
    repeats: number
    concurrency?: 1 | 2 | 4
    dryRun: boolean
    pdk?: string
    oldSkillsDir?: string
    customSkills?: string[] | null
    customTools?: string[] | null
    customFixture?: string | null
  }) => req<{ runId: string; status: string }>('/api/runs', { method: 'POST', body: JSON.stringify(body) }),
  cancelRun: (id: string) => req<{ cancelled: boolean }>(`/api/runs/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: '{}' }),
  regradeRun: (id: string) => req<{ gradeId: string; run: RunDetailResponse['run'] }>(`/api/runs/${encodeURIComponent(id)}/regrade`, { method: 'POST', body: '{}' }),
  saveFeedback: (id: string, body: { resultKey: string; verdict: string; note: string }) =>
    req<Record<string, any>>(`/api/runs/${encodeURIComponent(id)}/feedback`, { method: 'PUT', body: JSON.stringify(body) }),

  chats: (runId: string) => req<{ chats: ChatThread[] }>(`/api/runs/${encodeURIComponent(runId)}/chats`),
  streamChat: async (
    runId: string,
    body: { chatId?: string | null; question: string; model?: string; trialId?: string | null; scope?: AnalysisScope | null },
    callbacks: StreamChatCallbacks,
    signal?: AbortSignal,
  ): Promise<void> => {
    const res = await fetch(`/api/runs/${encodeURIComponent(runId)}/chat?stream=1`, {
      method: 'POST',
      headers: {
        ...HEADERS,
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      },
      body: JSON.stringify(body),
      signal,
    })
    if (!res.ok) {
      const txt = await res.text()
      let msg = `请求失败 (${res.status})`
      try { msg = JSON.parse(txt)?.error || msg } catch { /* plain text */ }
      throw new Error(msg)
    }
    const reader = res.body?.getReader()
    if (!reader) throw new Error('浏览器不支持流式读取响应')
    const decoder = new TextDecoder()
    let buffer = ''
    let eventName = 'message'

    const dispatch = (ev: string, dataStr: string) => {
      if (!dataStr) return
      let payload: any
      try { payload = JSON.parse(dataStr) } catch { return }
      if (ev === 'meta') callbacks.onMeta?.(payload)
      else if (ev === 'status') callbacks.onStatus?.(payload.text ?? '')
      else if (ev === 'thinking') callbacks.onThinking?.(payload.text ?? '')
      else if (ev === 'delta') callbacks.onDelta?.(payload.text ?? '')
      else if (ev === 'done') callbacks.onDone?.(payload, false)
      else if (ev === 'aborted') callbacks.onDone?.(payload, true)
      else if (ev === 'error') throw new Error(payload.error || 'AI 分析异常')
    }

    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const blocks = buffer.split('\n\n')
      buffer = blocks.pop() ?? ''
      for (const block of blocks) {
        eventName = 'message'
        const dataLines: string[] = []
        for (const line of block.split('\n')) {
          if (line.startsWith('event:')) eventName = line.slice(6).trim()
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim())
        }
        if (dataLines.length) dispatch(eventName, dataLines.join('\n'))
      }
    }
  },

  releases: () => req<{ releases: ReleaseMeta[] }>('/api/releases'),
  releaseDetail: (id: string) => req<ReleaseSnapshot>(`/api/releases/${encodeURIComponent(id)}`),
  publishRelease: (body: {
    runId: string
    title: string
    subtitle?: string
    notes?: string
    tags?: string[]
    pinned?: boolean
    auditId?: string | null
    aiSummary?: string
  }) => req<ReleaseSnapshot>('/api/releases', { method: 'POST', body: JSON.stringify(body) }),
  updateRelease: (id: string, body: Partial<{ title: string; subtitle: string; notes: string; tags: string[]; pinned: boolean; aiSummary: string }>) =>
    req<ReleaseSnapshot>(`/api/releases/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(body) }),
  deleteRelease: (id: string) =>
    req<{ deleted: string }>(`/api/releases/${encodeURIComponent(id)}`, { method: 'DELETE' }),
}

export function fmtPct(value: number | null | undefined, digits = 1): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  return `${(value * 100).toFixed(digits)}%`
}

export function fmtTokens(n: number | null | undefined): string {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '0'
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return String(Math.round(n))
}

export function fmtSpeed(tokPerSec: number | null | undefined): string {
  if (typeof tokPerSec !== 'number' || !Number.isFinite(tokPerSec) || tokPerSec <= 0) return '—'
  return `${tokPerSec.toFixed(1)} tok/s`
}

export function fmtSec(sec: number | null | undefined): string {
  if (typeof sec !== 'number' || !Number.isFinite(sec)) return '—'
  if (sec >= 60) {
    const m = Math.floor(sec / 60)
    const s = (sec % 60).toFixed(0)
    return `${m}m ${s}s`
  }
  return `${sec.toFixed(1)}s`
}

export function fmtMs(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—'
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)}s`
  return `${Math.round(ms)}ms`
}

export function fmtCost(usd: number | null | undefined): string {
  if (typeof usd !== 'number' || !Number.isFinite(usd)) return '—'
  if (usd === 0) return '$0.00'
  if (usd < 0.001 && usd > 0) return `$${usd.toFixed(5)}`
  if (usd < 0.1) return `$${usd.toFixed(4)}`
  return `$${usd.toFixed(2)}`
}

export function fmtDualCost(
  usd: number | null | undefined,
  cny?: number | null,
  usdToCny = 7.2,
): string {
  if (typeof usd !== 'number' || !Number.isFinite(usd)) return '未配置价格'
  const cnyVal = typeof cny === 'number' && Number.isFinite(cny) ? cny : usd * (usdToCny || 7.2)
  const uStr = fmtCost(usd)
  const cStr = cnyVal === 0 ? '¥0.00' : fmtCny(cnyVal)
  return `${uStr} (${cStr})`
}

export function modelVendor(model: string): { id: string; label: string } {
  const raw = String(model ?? '').trim().toLowerCase()
  const bare = raw.includes('/') ? raw.slice(raw.lastIndexOf('/') + 1) : raw
  if (/\bclaude\b|anthropic/.test(bare) || /claude/.test(raw)) return { id: 'anthropic', label: 'Anthropic' }
  if (/\bgpt\b|^o[134]-|openai|chatgpt/.test(bare) || /\bgpt-/.test(raw)) return { id: 'openai', label: 'OpenAI' }
  if (/\bgemini\b|gemma/.test(bare) || /gemini/.test(raw)) return { id: 'google', label: 'Google' }
  if (/\bdeepseek\b/.test(bare) || /deepseek/.test(raw)) return { id: 'deepseek', label: 'DeepSeek' }
  if (/\bqwen\b|qwq/.test(bare)) return { id: 'qwen', label: 'Alibaba Qwen' }
  if (/\bminimax\b/.test(bare)) return { id: 'minimax', label: 'MiniMax' }
  if (/\bkimi\b|moonshot/.test(bare)) return { id: 'moonshot', label: 'Moonshot' }
  if (/\bglm\b/.test(bare)) return { id: 'zhipu', label: 'Z AI' }
  if (/\bgrok\b/.test(bare)) return { id: 'xai', label: 'xAI' }
  if (/\bllama\b/.test(bare)) return { id: 'meta', label: 'Meta' }
  // Unknown models stay isolated in their own group so unrelated unknowns never highlight each other
  return { id: `unknown:${raw || 'other'}`, label: bare || '其他' }
}

export function fmtCny(cny: number | null | undefined): string {
  if (typeof cny !== 'number' || !Number.isFinite(cny)) return '—'
  if (cny < 0.01 && cny > 0) return `¥${cny.toFixed(4)}`
  if (cny < 1) return `¥${cny.toFixed(3)}`
  return `¥${cny.toFixed(2)}`
}

export function fmtFom(fom: number | null | undefined): string {
  if (typeof fom !== 'number' || !Number.isFinite(fom)) return '—'
  return fom.toFixed(2)
}

export function fmtDate(iso: string | null | undefined): string {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const pad = (x: number) => String(x).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function fmtRelativeTime(iso: string | null | undefined): string {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const diffSec = Math.max(0, Math.round((Date.now() - d.getTime()) / 1000))
  if (diffSec < 60) return '刚刚'
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}分钟前`
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}小时前`
  return fmtDate(iso).slice(5)
}

export function shortModel(model: string): string {
  if (!model) return 'unknown'
  const idx = model.indexOf('/')
  const bare = idx >= 0 ? model.slice(idx + 1) : model
  return bare.replace(/-(?:20\d{6}|\d{4})$/, '')
}

export function variantLabel(variant: string): string {
  const map: Record<string, string> = {
    with_skill: '带技能',
    'with-skill': '带技能',
    without_skill: '不带技能',
    'without-skill': '不带技能',
    custom: '自定义组合',
    leave_out_spectre: '关闭仿真技能',
    leave_out_virtuoso: '关闭画图技能',
    old_skill: '旧版技能',
    trigger: '首步选技能',
  }
  return map[variant] ?? variant
}

export function suiteShortLabel(suite: string | undefined): string {
  const map: Record<string, string> = {
    fast: '快速离线',
    spectre: 'Spectre 仿真',
    virtuoso: 'Virtuoso 实机',
    'model-bench': '模型能力对比',
  }
  return map[suite ?? ''] ?? (suite || 'Spectre 仿真')
}

export function tierShortLabel(tier: string | undefined): string {
  const map: Record<string, string> = {
    T1: 'T1 基础离线',
    T2: 'T2 常规实操',
    T3: 'T3 复杂调参',
    T4: 'T4 实机边界',
  }
  return map[tier ?? ''] ?? (tier || 'T2 常规实操')
}

export function statusInfo(status: string, passed?: boolean): { label: string; tone: 'pass' | 'fail' | 'warn' | 'muted' } {
  const s = String(status || '').toUpperCase()
  if (s === 'PASSED' || s === 'PASS' || passed === true) return { label: '通过', tone: 'pass' }
  if (s === 'COMPLETED') return { label: '已完成', tone: 'pass' }
  if (s === 'EARLY_STOPPED') return { label: '提前中止', tone: 'warn' }
  if (s === 'BLOCKED') return { label: '环境阻塞', tone: 'muted' }
  if (s === 'RUNNING') return { label: '运行中', tone: 'warn' }
  if (s === 'CANCELLED') return { label: '已取消', tone: 'muted' }
  if (s === 'ERROR' || s === 'FAILED' || s === 'FAIL') return { label: '未通过', tone: 'fail' }
  return { label: s || '未知', tone: 'muted' }
}
