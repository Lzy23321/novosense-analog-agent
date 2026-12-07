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
export interface Usage {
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
export interface Member extends Snapshot {
  totalTokens: number
  monthTokens: number
  mainModel: string
  cacheHitRate: number | null
}
export interface Overview {
  month: string
  kpis: { boundMembers: number; monthTokens: number; activeMinutes: number; averageCacheHitRate: number | null }
  members: Member[]
}
export interface Methods {
  getStatus: Status
  verifyAndBind: { ok: true; keyTail: string; modelsCount: number; balance: Balance }
  getBalance: Balance
  unbind: Binding
  getCompanyOverview: Overview
}
export const apiPrefix = '/novosense-account-admin/api/'
