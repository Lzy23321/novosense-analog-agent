import { randomUUID } from 'node:crypto'
import {
  AI_QUADRANTS,
  BUG_CATEGORIES,
  DRAFT_TTL_MS,
  GENERAL_CATEGORIES,
  MAX_BODY_CHARS,
  MAX_EXCERPT_CHARS,
  MAX_LOG_TAIL_CHARS,
  MAX_PENDING_DRAFTS,
  MAX_REPLY_CHARS,
  MAX_TITLE_CHARS,
  QUADRANTS,
  SUBMIT_RATE_LIMIT,
  SUBMIT_RATE_WINDOW_MS,
  TICKET_STATUSES,
  TICKET_TYPES,
} from '../shared/constants.ts'
import type {
  AdminFilterRequest,
  AdminListResponse,
  AiDiagnosis,
  AiQuadrant,
  BugCategory,
  DiagnosticsSnapshot,
  ExportResponse,
  Identity,
  PendingDraft,
  RootCauseQuadrant,
  StatusResponse,
  StoredTicket,
  TicketStatus,
  TicketView,
} from '../shared/types.ts'
import { isAuthorizedAdmin } from './admin-group.ts'
import { collectDiagnostics } from './diagnostics.ts'
import { FeedbackError } from './errors.ts'
import { collectRuntimeSecrets, scrubSecrets } from './redact.ts'
import {
  generateTicketId,
  listTickets,
  resolveFeedbackDir,
  validateSnapshot,
  writeInboxTicket,
  writeTriageRecord,
  type StorageDeps,
} from './storage.ts'

export interface JournalEvent {
  type?: string
  content?: unknown
  text?: unknown
  message?: { role?: string; content?: unknown }
}

export interface SessionQueryLike {
  observeSession(id: string, options: { signal: AbortSignal; projectionMode: 'none' }): Promise<{
    events: readonly JournalEvent[]
    [Symbol.dispose](): void
  }>
}

export interface ServiceOptions {
  feedbackDir?: string
  dshHome?: string
  baseDir?: string
  env?: NodeJS.ProcessEnv
  sessionQuery?: SessionQueryLike
  storageDeps?: StorageDeps
  warn?: (msg: string) => void
}

export type FeedbackEvent =
  | { type: 'draft'; draftId: string; sessionId?: string }
  | { type: 'changed' }

const ALL_CATEGORIES = [...GENERAL_CATEGORIES, ...BUG_CATEGORIES] as const

const QUADRANT_LABELS: Record<RootCauseQuadrant, string> = {
  base_bug: '底座/插件代码 BUG',
  skill_prompt: 'Skill 或提示词缺陷',
  env_config: '站点或个人环境配置',
  external_eda: '外部 EDA 或集群环境',
  none: '未归因',
}

const STATUS_LABELS: Record<TicketStatus, string> = {
  pending: '待处理',
  confirmed: '已确认',
  in_progress: '处理中',
  resolved: '已解决',
  closed: '已关闭',
}

const TYPE_LABELS = {
  bug_ai: 'BUG 诊断',
  bug_direct: 'BUG 直报',
  general: '意见反馈',
} as const

function isOneOf<const T extends readonly string[]>(list: T, value: unknown): value is T[number] {
  return typeof value === 'string' && list.includes(value)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function extractTextContent(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (Array.isArray(value)) {
    const parts: string[] = []
    for (const item of value) {
      if (typeof item === 'string') parts.push(item)
      else if (isRecord(item) && item.type === 'text' && typeof item.text === 'string') {
        parts.push(item.text)
      }
    }
    return parts.join('\n').trim()
  }
  return ''
}

function formatDiagnosisMarkdown(input: {
  quadrant: AiQuadrant
  summary: string
  conclusion: string
  evidence: string[]
  suggestedFix: string
}): string {
  const lines = [
    '## 问题摘要',
    `- 归因：${QUADRANT_LABELS[input.quadrant]}`,
    `- 现象：${input.summary}`,
    '',
    '## 根因分析',
    input.conclusion,
  ]
  if (input.evidence.length) {
    lines.push('', '## 关键证据', ...input.evidence.map((e, i) => `${i + 1}. ${e}`))
  }
  if (input.suggestedFix) {
    lines.push('', '## 建议方向', input.suggestedFix)
  }
  return lines.join('\n')
}

function parseFilter(raw: Record<string, unknown>): AdminFilterRequest {
  const limit = typeof raw.limit === 'number' && Number.isSafeInteger(raw.limit) && raw.limit > 0
    ? Math.min(raw.limit, 500)
    : undefined
  const offset = typeof raw.offset === 'number' && Number.isSafeInteger(raw.offset) && raw.offset >= 0
    ? Math.min(raw.offset, 500)
    : undefined
  return {
    query: typeof raw.query === 'string' ? raw.query : undefined,
    type: raw.type === 'all' || isOneOf(TICKET_TYPES, raw.type) ? raw.type : 'all',
    category: raw.category === 'all' || isOneOf(ALL_CATEGORIES, raw.category) ? raw.category : 'all',
    quadrant: raw.quadrant === 'all' || isOneOf(QUADRANTS, raw.quadrant) ? raw.quadrant : 'all',
    status: raw.status === 'all' || isOneOf(TICKET_STATUSES, raw.status) ? raw.status : 'all',
    limit,
    offset,
  }
}

export class FeedbackService {
  readonly listeners = new Set<(event: FeedbackEvent) => void>()
  private readonly pendingDrafts = new Map<string, { draft: PendingDraft; expiresAt: number }>()
  private readonly submitTimestamps: number[] = []
  private inFlightDrafts = 0
  private readonly warn: (msg: string) => void
  private readonly env: NodeJS.ProcessEnv

  constructor(
    private readonly identity: Identity,
    private readonly options: ServiceOptions = {},
  ) {
    this.warn = options.warn ?? (() => undefined)
    this.env = options.env ?? process.env
  }

  get feedbackDir(): string {
    return resolveFeedbackDir(this.options.feedbackDir, this.env)
  }

  private emit(event: FeedbackEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch (error) {
        this.warn('分发反馈事件失败：' + String(error))
      }
    }
  }

  private pruneDrafts(now = Date.now()): void {
    for (const [id, entry] of this.pendingDrafts) {
      if (entry.expiresAt <= now) this.pendingDrafts.delete(id)
    }
    while (this.pendingDrafts.size > MAX_PENDING_DRAFTS) {
      const oldest = this.pendingDrafts.keys().next().value
      if (!oldest) break
      this.pendingDrafts.delete(oldest)
    }
  }

  private checkRateLimit(now = Date.now()): void {
    while (this.submitTimestamps.length && now - this.submitTimestamps[0] > SUBMIT_RATE_WINDOW_MS) {
      this.submitTimestamps.shift()
    }
    if (this.submitTimestamps.length >= SUBMIT_RATE_LIMIT) {
      throw new FeedbackError('errRateLimit', '提交过于频繁，请稍后再试', 429)
    }
    this.submitTimestamps.push(now)
  }

  private async isAdmin(): Promise<boolean> {
    return isAuthorizedAdmin(
      this.identity.username,
      this.identity.uid,
      this.options.storageDeps?.uidFor,
      this.warn,
      this.options.storageDeps?.adminGroupFor,
    )
  }

  async getStatus(): Promise<StatusResponse> {
    this.pruneDrafts()
    let isAdmin = false
    try {
      isAdmin = await this.isAdmin()
    } catch (error) {
      this.warn('管理员身份校验异常，按普通用户降级展示：' + String(error))
    }
    const latestDraft = [...this.pendingDrafts.values()].at(-1)?.draft
    return {
      username: this.identity.username,
      displayName: this.identity.displayName,
      uid: this.identity.uid,
      isAdmin,
      configured: Boolean(this.feedbackDir),
      pendingDraftId: latestDraft?.draftId,
    }
  }

  async getDiagnostics(): Promise<DiagnosticsSnapshot> {
    return collectDiagnostics(this.identity, {
      dshHome: this.options.dshHome,
      baseDir: this.options.baseDir,
      env: this.env,
      warn: this.warn,
    })
  }

  async readSessionExcerpt(sessionId?: string): Promise<string> {
    if (!sessionId || !this.options.sessionQuery) return ''
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 3000)
    try {
      const observed = await this.options.sessionQuery.observeSession(sessionId, {
        signal: controller.signal,
        projectionMode: 'none',
      })
      try {
        const secrets = await collectRuntimeSecrets(this.options.dshHome ?? this.env.DSH_HOME, this.env, this.warn)
        const turns: string[] = []
        for (const event of observed.events) {
          if (event.type === 'user/message' || event.type === 'user') {
            const text = extractTextContent(event.content ?? event.text ?? event.message?.content)
            if (text) turns.push('User: ' + scrubSecrets(text, secrets).slice(0, 1200))
          } else if (event.type === 'assistant/message' || event.type === 'assistant') {
            const text = extractTextContent(event.content ?? event.text ?? event.message?.content)
            if (text) turns.push('Assistant: ' + scrubSecrets(text, secrets).slice(0, 1200))
          }
        }
        if (!turns.length) return ''
        return turns.slice(-4).join('\n\n').slice(0, MAX_EXCERPT_CHARS)
      } finally {
        observed[Symbol.dispose]()
      }
    } catch (error) {
      this.warn('读取会话摘录失败：' + String(error))
      return ''
    } finally {
      clearTimeout(timer)
    }
  }

  async prepareDraft(input: {
    sessionId?: string
    title: string
    category: BugCategory
    quadrant: AiQuadrant
    summary: string
    conclusion: string
    evidence: string[]
    suggestedFix: string
  }): Promise<PendingDraft> {
    if (this.inFlightDrafts >= 4) {
      throw new FeedbackError('errRateLimit', '诊断草稿生成并发过多，请稍后重试', 429)
    }
    this.inFlightDrafts++
    try {
      this.pruneDrafts()
    const secrets = await collectRuntimeSecrets(this.options.dshHome ?? this.env.DSH_HOME, this.env, this.warn)
    const scrub = (s: string, max: number) => scrubSecrets(s.trim(), secrets).slice(0, max)
    const title = scrub(input.title || `[${input.category}] 问题报告`, MAX_TITLE_CHARS)
    const summary = scrub(input.summary || title, 4000)
    const conclusion = scrub(input.conclusion || summary, 4000)
    const evidence = input.evidence.map(item => scrub(item, 1000)).filter(Boolean).slice(0, 12)
    const suggestedFix = scrub(input.suggestedFix, 4000)
    const body = scrub(
      formatDiagnosisMarkdown({
        quadrant: input.quadrant,
        summary,
        conclusion,
        evidence,
        suggestedFix,
      }),
      MAX_BODY_CHARS,
    )
    const [snapshot, excerptText] = await Promise.all([
      this.getDiagnostics(),
      this.readSessionExcerpt(input.sessionId),
    ])
    const draft: PendingDraft = {
      draftId: 'draft-' + randomUUID().slice(0, 12),
      sessionId: input.sessionId,
      createdAt: new Date().toISOString(),
      category: input.category,
      quadrant: input.quadrant,
      title,
      body,
      aiDiagnosis: {
        quadrant: input.quadrant,
        conclusion,
        evidence,
        suggestedFix,
      },
      snapshot,
      excerptText,
    }
      this.pendingDrafts.set(draft.draftId, { draft, expiresAt: Date.now() + DRAFT_TTL_MS })
      this.pruneDrafts()
      this.emit({ type: 'draft', draftId: draft.draftId, sessionId: draft.sessionId })
      return draft
    } finally {
      this.inFlightDrafts = Math.max(0, this.inFlightDrafts - 1)
    }
  }

  getPendingDraft(draftId?: string): PendingDraft | null {
    this.pruneDrafts()
    if (draftId) return this.pendingDrafts.get(draftId)?.draft ?? null
    return [...this.pendingDrafts.values()].at(-1)?.draft ?? null
  }

  dismissDraft(draftId?: string): void {
    if (draftId) this.pendingDrafts.delete(draftId)
    else this.pendingDrafts.clear()
  }

  async submit(raw: Record<string, unknown>): Promise<TicketView> {
    if (!isOneOf(TICKET_TYPES, raw.type)) {
      throw new FeedbackError('errBadRequest', '无效的提交类型', 400)
    }
    if (!isOneOf(ALL_CATEGORIES, raw.category)) {
      throw new FeedbackError('errBadRequest', '无效的分类', 400)
    }
    const quadrant: RootCauseQuadrant = isOneOf(QUADRANTS, raw.quadrant) ? raw.quadrant : 'none'
    const rawTitle = typeof raw.title === 'string' ? raw.title.trim() : ''
    const rawBody = typeof raw.body === 'string' ? raw.body.trim() : ''
    if (!rawTitle || !rawBody) {
      throw new FeedbackError('errBadRequest', '请填写标题和内容', 400)
    }
    if (rawTitle.length > MAX_TITLE_CHARS || rawBody.length > MAX_BODY_CHARS) {
      throw new FeedbackError('errTooLarge', '标题或内容超出长度限制', 413)
    }

    this.checkRateLimit()

    const secrets = await collectRuntimeSecrets(this.options.dshHome ?? this.env.DSH_HOME, this.env, this.warn)
    const scrub = (s: string, max: number) => scrubSecrets(s, secrets).slice(0, max)
    const title = scrub(rawTitle, MAX_TITLE_CHARS)
    const body = scrub(rawBody, MAX_BODY_CHARS)

    // Never silently harvest unseen logs or session turns at submit time; persist ONLY user-confirmed payload.
    let snapshot: DiagnosticsSnapshot | undefined
    if (raw.type !== 'general' && raw.includeSnapshot !== false) {
      const provided = validateSnapshot(raw.snapshot)
      if (provided) {
        snapshot = {
          product: scrub(provided.product, 128),
          dshVersion: scrub(provided.dshVersion, 64),
          os: scrub(provided.os, 128),
          nodeVersion: scrub(provided.nodeVersion, 64),
          plugins: provided.plugins.map(p => scrub(p, 128)),
          logTail: scrub(provided.logTail, MAX_LOG_TAIL_CHARS),
          collectedAt: provided.collectedAt,
        }
      }
    }

    const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId.slice(0, 128) : undefined
    const includeExcerpt = raw.type !== 'general' && Boolean(raw.includeExcerpt)
    let excerptText: string | undefined
    if (includeExcerpt && typeof raw.excerptText === 'string' && raw.excerptText.trim()) {
      excerptText = scrub(raw.excerptText.trim(), MAX_EXCERPT_CHARS)
    }

    this.pruneDrafts()
    const pendingEntry = typeof raw.draftId === 'string' ? this.pendingDrafts.get(raw.draftId)?.draft : undefined
    const matchesConfirmedDraft = Boolean(pendingEntry && rawBody === pendingEntry.body.trim())
    let aiDiagnosis: AiDiagnosis | undefined
    if (matchesConfirmedDraft && isRecord(raw.aiDiagnosis) && isOneOf(AI_QUADRANTS, raw.aiDiagnosis.quadrant)) {
      aiDiagnosis = {
        quadrant: raw.aiDiagnosis.quadrant,
        conclusion: scrub(typeof raw.aiDiagnosis.conclusion === 'string' ? raw.aiDiagnosis.conclusion : '', 4000),
        evidence: Array.isArray(raw.aiDiagnosis.evidence)
          ? raw.aiDiagnosis.evidence.filter((e): e is string => typeof e === 'string').map(e => scrub(e, 1000)).slice(0, 12)
          : [],
        suggestedFix: scrub(typeof raw.aiDiagnosis.suggestedFix === 'string' ? raw.aiDiagnosis.suggestedFix : '', 4000),
      }
    }

    const now = new Date()
    const ticket: StoredTicket = {
      schemaVersion: 1,
      id: generateTicketId(now),
      type: raw.type,
      category: raw.category,
      quadrant,
      title,
      body,
      reporter: this.identity.username,
      reporterUid: this.identity.uid,
      reporterDisplayName: this.identity.displayName,
      createdAt: now.toISOString(),
      sessionId,
      aiDiagnosis,
      snapshot,
      includeExcerpt: Boolean(includeExcerpt && excerptText),
      excerptText: includeExcerpt ? excerptText : undefined,
    }

    await writeInboxTicket(this.feedbackDir, this.identity, ticket, this.options.storageDeps)
    if (typeof raw.draftId === 'string') this.pendingDrafts.delete(raw.draftId)
    this.emit({ type: 'changed' })

    return {
      id: ticket.id,
      type: ticket.type,
      category: ticket.category,
      quadrant: ticket.quadrant,
      status: 'pending',
      title: ticket.title,
      body: ticket.body,
      reporter: ticket.reporter,
      reporterUid: ticket.reporterUid,
      reporterDisplayName: ticket.reporterDisplayName,
      createdAt: ticket.createdAt,
      updatedAt: ticket.createdAt,
      aiDiagnosis: ticket.aiDiagnosis,
      snapshot: ticket.snapshot,
      includeExcerpt: ticket.includeExcerpt,
      excerptText: ticket.excerptText,
      adminReply: '',
    }
  }

  async listMine(): Promise<TicketView[]> {
    return listTickets(this.feedbackDir, this.identity, 'mine', this.options.storageDeps)
  }

  private filterTickets(tickets: TicketView[], filter: AdminFilterRequest): TicketView[] {
    const query = (filter.query || '').trim().toLowerCase()
    return tickets.filter(t => {
      if (filter.type && filter.type !== 'all' && t.type !== filter.type) return false
      if (filter.category && filter.category !== 'all' && t.category !== filter.category) return false
      if (filter.quadrant && filter.quadrant !== 'all' && t.quadrant !== filter.quadrant) return false
      if (filter.status && filter.status !== 'all' && t.status !== filter.status) return false
      if (query) {
        const hay = `${t.id} ${t.title} ${t.reporter} ${t.reporterDisplayName} ${t.category} ${t.body} ${t.adminReply} ${QUADRANT_LABELS[t.quadrant]}`.toLowerCase()
        if (!hay.includes(query)) return false
      }
      return true
    })
  }

  async listAdmin(rawFilter: Record<string, unknown> = {}): Promise<AdminListResponse> {
    const filter = parseFilter(rawFilter)
    const all = await listTickets(this.feedbackDir, this.identity, 'admin', this.options.storageDeps)
    const counts = {
      total: all.length,
      pending: all.filter(t => t.status === 'pending').length,
      active: all.filter(t => t.status === 'confirmed' || t.status === 'in_progress').length,
      resolved: all.filter(t => t.status === 'resolved').length,
    }
    const filtered = this.filterTickets(all, filter)
    const start = filter.offset ?? 0
    const paged = filter.limit !== undefined ? filtered.slice(start, start + filter.limit) : filtered.slice(start)
    return {
      tickets: paged,
      counts,
    }
  }

  async triage(raw: Record<string, unknown>): Promise<TicketView> {
    const ticketId = typeof raw.ticketId === 'string' ? raw.ticketId : ''
    if (!isOneOf(TICKET_STATUSES, raw.status)) {
      throw new FeedbackError('errBadRequest', '无效的状态值', 400)
    }
    if (!isOneOf(QUADRANTS, raw.quadrant)) {
      throw new FeedbackError('errBadRequest', '无效的归因值', 400)
    }
    const adminReply = typeof raw.adminReply === 'string' ? raw.adminReply.trim() : ''
    if (adminReply.length > MAX_REPLY_CHARS) {
      throw new FeedbackError('errTooLarge', '回复内容过长', 413)
    }
    const secrets = await collectRuntimeSecrets(this.options.dshHome ?? this.env.DSH_HOME, this.env, this.warn)
    const cleanReply = scrubSecrets(adminReply, secrets)
    const updated = await writeTriageRecord(
      this.feedbackDir,
      this.identity,
      {
        ticketId,
        status: raw.status,
        quadrant: raw.quadrant,
        adminReply: cleanReply,
      },
      this.options.storageDeps,
    )
    this.emit({ type: 'changed' })
    return updated
  }

  async exportSummary(raw: Record<string, unknown>): Promise<ExportResponse> {
    const format = raw.format === 'json' ? 'json' : 'md'
    const { tickets } = await this.listAdmin(raw)
    const day = new Date().toISOString().slice(0, 10)
    if (format === 'json') {
      return {
        format: 'json',
        filename: `novolab-feedback-${day}.json`,
        count: tickets.length,
        content: JSON.stringify({
          exportedAt: new Date().toISOString(),
          total: tickets.length,
          items: tickets.map(t => ({
            id: t.id,
            type: TYPE_LABELS[t.type],
            status: STATUS_LABELS[t.status],
            category: t.category,
            quadrant: QUADRANT_LABELS[t.quadrant],
            reporter: t.reporter,
            title: t.title,
            adminReply: t.adminReply,
            createdAt: t.createdAt,
            updatedAt: t.updatedAt,
          })),
        }, null, 2),
      }
    }
    const lines = [
      '# NovaLab 反馈与 BUG 排期汇总',
      '',
      `导出时间：${new Date().toISOString()} · 共 ${tickets.length} 条`,
      '',
      '| 编号 | 类型 | 状态 | 分类 | 归因 | 提报人 | 标题 |',
      '|---|---|---|---|---|---|---|',
      ...tickets.map(t =>
        `| ${t.id} | ${TYPE_LABELS[t.type]} | ${STATUS_LABELS[t.status]} | ${t.category} | ${QUADRANT_LABELS[t.quadrant]} | @${t.reporter} | ${t.title.replace(/\|/g, '/')} |`,
      ),
    ]
    if (tickets.length) {
      lines.push('', '## 明细')
      for (const t of tickets) {
        lines.push(
          '',
          `### ${t.id} · ${t.title}`,
          `- 状态：${STATUS_LABELS[t.status]} ｜ 类型：${TYPE_LABELS[t.type]} ｜ 分类：${t.category} ｜ 归因：${QUADRANT_LABELS[t.quadrant]} ｜ 提报人：@${t.reporter}`,
        )
        if (t.adminReply) lines.push(`- 管理员回复：${t.adminReply}`)
      }
    }
    return {
      format: 'md',
      filename: `novolab-feedback-${day}.md`,
      count: tickets.length,
      content: lines.join('\n') + '\n',
    }
  }
}
