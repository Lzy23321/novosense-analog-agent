import type {
  AI_QUADRANTS,
  BUG_CATEGORIES,
  GENERAL_CATEGORIES,
  QUADRANTS,
  TICKET_STATUSES,
  TICKET_TYPES,
} from './constants.ts'

export type GeneralCategory = (typeof GENERAL_CATEGORIES)[number]
export type BugCategory = (typeof BUG_CATEGORIES)[number]
export type FeedbackCategory = GeneralCategory | BugCategory
export type RootCauseQuadrant = (typeof QUADRANTS)[number]
export type AiQuadrant = (typeof AI_QUADRANTS)[number]
export type TicketStatus = (typeof TICKET_STATUSES)[number]
export type TicketType = (typeof TICKET_TYPES)[number]

export interface Identity {
  username: string
  displayName: string
  uid: number
}

export interface DiagnosticsSnapshot {
  product: string
  dshVersion: string
  os: string
  nodeVersion: string
  plugins: string[]
  logTail: string
  collectedAt: string
}

export interface AiDiagnosis {
  quadrant: AiQuadrant
  conclusion: string
  evidence: string[]
  suggestedFix: string
}

export interface StoredTicket {
  schemaVersion: 1
  id: string
  type: TicketType
  category: FeedbackCategory
  quadrant: RootCauseQuadrant
  title: string
  body: string
  reporter: string
  reporterUid: number
  reporterDisplayName: string
  createdAt: string
  sessionId?: string
  aiDiagnosis?: AiDiagnosis
  snapshot?: DiagnosticsSnapshot
  includeExcerpt: boolean
  excerptText?: string
}

export interface TriageRecord {
  schemaVersion: 1
  ticketId: string
  status: TicketStatus
  quadrant: RootCauseQuadrant
  adminReply: string
  updatedAt: string
  updatedBy: string
  updatedByUid: number
}

export interface TicketView {
  id: string
  type: TicketType
  category: FeedbackCategory
  quadrant: RootCauseQuadrant
  status: TicketStatus
  title: string
  body: string
  reporter: string
  reporterUid: number
  reporterDisplayName: string
  createdAt: string
  updatedAt: string
  aiDiagnosis?: AiDiagnosis
  snapshot?: DiagnosticsSnapshot
  includeExcerpt: boolean
  excerptText?: string
  adminReply: string
  updatedBy?: string
}

export interface PendingDraft {
  draftId: string
  sessionId?: string
  createdAt: string
  category: BugCategory
  quadrant: AiQuadrant
  title: string
  body: string
  aiDiagnosis: AiDiagnosis
  snapshot: DiagnosticsSnapshot
  excerptText: string
}

export interface StatusResponse {
  username: string
  displayName: string
  uid: number
  isAdmin: boolean
  configured: boolean
  pendingDraftId?: string
}

export interface SubmitRequest {
  type: TicketType
  category: FeedbackCategory
  quadrant?: RootCauseQuadrant
  title: string
  body: string
  sessionId?: string
  includeSnapshot?: boolean
  snapshot?: DiagnosticsSnapshot
  includeExcerpt?: boolean
  excerptText?: string
  aiDiagnosis?: AiDiagnosis
  draftId?: string
}

export interface TriageRequest {
  ticketId: string
  status: TicketStatus
  quadrant: RootCauseQuadrant
  adminReply: string
}

export interface AdminFilterRequest {
  query?: string
  type?: TicketType | 'all'
  category?: FeedbackCategory | 'all'
  quadrant?: RootCauseQuadrant | 'all'
  status?: TicketStatus | 'all'
  limit?: number
  offset?: number
}

export interface ExportRequest extends AdminFilterRequest {
  format: 'md' | 'json'
}

export interface ExportResponse {
  format: 'md' | 'json'
  filename: string
  count: number
  content: string
}

export interface AdminListResponse {
  tickets: TicketView[]
  counts: {
    total: number
    pending: number
    active: number
    resolved: number
  }
}

export interface Methods {
  getStatus: StatusResponse
  submit: { ticket: TicketView }
  listMine: { tickets: TicketView[] }
  getDiagnostics: { snapshot: DiagnosticsSnapshot; excerptText: string }
  getPendingDraft: { draft: PendingDraft | null }
  dismissDraft: { ok: true }
  'admin/list': AdminListResponse
  'admin/triage': { ticket: TicketView }
  'admin/export': ExportResponse
}
