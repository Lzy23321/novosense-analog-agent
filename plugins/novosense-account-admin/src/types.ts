export interface Identity { userId: string; displayName: string; uid: number }
export interface Binding { bound: boolean; keyTail: string }
export interface Status extends Identity, Binding {
  fastHubUrl: string
  balancePortalUrl: string
  isAdmin: boolean
  onboardingEnabled: boolean
}
export interface Balance {
  balance: number
  available_credits: number
  credit_rate: number
  amount: number
  currency: string
  symbol: string
  status: string
  subscription_type: string
  billing_account_id: string
  tenant_id: string
}
// input always excludes reads and writes. Only the lifetime totalInputTokens includes both.
export interface TokenParts { input: number; output: number; cacheRead: number; cacheWrite: number }
export interface DailyModelUsage extends TokenParts {
  costCny: number | null
  unpriced?: boolean
  unpricedTokens?: number
}
export interface Activity { activeMinutes: number; lastActiveAt: string }
export interface Usage {
  dailyByModel?: Record<string, Record<string, DailyModelUsage>>
  dailyActivity?: Record<string, Activity>
  // Anonymous sets of active days with identical session patterns grouped together.
  sessionDays?: Record<string, number>
  totalCostCny?: number
  unpricedTokens?: number
  totalInputTokens: number
  totalOutputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  activeMinutes: number
  lastActiveAt: string | null
  models: Record<string, number>
  daily: Record<string, number>
}
export interface Snapshot extends Identity, Binding, Usage { sessionsCount: number }
export interface Rates extends Record<keyof TokenParts, number | null> {
  cacheWrite1h: number | null
  cacheWrite12h: number | null
}
export interface Price extends Rates {
  id: string
  aliases: string[]
  tiers: (Rates & { above: number })[]
}
export interface Pricing {
  source: 'live' | 'cache' | 'unavailable'
  currency: 'CNY'
  syncedAt: string | null
  models: Price[]
}
export interface OverviewQuery { from?: string; to?: string; refreshPricing?: boolean }
export interface Totals {
  totalTokens: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  pricedTokens: number
  unpricedTokens: number
  hasUnpriced: boolean
  estimatedCostCny: number | null
  estimated: boolean
  incomplete: boolean
  cacheHitRate: number | null
}
export interface ModelSummary extends Totals { model: string; priced: boolean }
export interface Member extends Identity, Binding, Totals {
  mainModel: string
  modelDetails: ModelSummary[]
  activeMinutes: number
  lastActiveAt: string | null
  sessionsCount: number | null
  activityIncomplete: boolean
}
export interface Overview {
  from: string
  to: string
  kpis: Totals & { boundMembers: number; activeMembers: number; activeMinutes: number; averageCacheHitRate: number | null }
  dailySeries: (Totals & { date: string })[]
  modelBreakdown: ModelSummary[]
  members: Member[]
  pricing: Pricing
  fastHubAdminUrl: string
}
export interface Methods {
  getStatus: Status
  verifyAndBind: { ok: true; keyTail: string; modelsCount: number; balance: Balance }
  getBalance: Balance
  unbind: Binding
  getCompanyOverview: Overview
}
export const apiPrefix = '/novosense-account-admin/api/'
