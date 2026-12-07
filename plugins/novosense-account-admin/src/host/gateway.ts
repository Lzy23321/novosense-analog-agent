import type { Balance } from '../types'

export class AccountError extends Error {
  constructor(readonly code: string, message: string, readonly status: number) { super(message) }
}
function invalidResponse(): never {
  throw new AccountError('invalidResponse', '网关返回的数据不完整，请重试', 502)
}
const amount = (value: unknown) => {
  const n = typeof value === 'number' || (typeof value === 'string' && value.trim()) ? Number(value) : NaN
  return Number.isFinite(n) ? n : invalidResponse()
}
export class Gateway {
  readonly base: string
  constructor(base: string, readonly timeout = 8000) {
    const url = new URL(base)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash)
      throw new Error('网关地址必须是有效的 HTTP 或 HTTPS 地址')
    this.base = url.href.replace(/\/+$/, '')
  }
  private async request(path: string, key: string, signal: AbortSignal) {
    try {
      const res = await fetch(this.base + path, { headers: { Authorization: 'Bearer ' + key }, redirect: 'error', signal })
      if (!res.ok) {
        await res.body?.cancel()
        if (res.status === 401) throw new AccountError('invalidKey', 'API Key 无效，请检查后重试', 401)
        throw new AccountError('gatewayError', '网关请求失败，请稍后重试', 502)
      }
      return await res.json()
    } catch (error) {
      if (error instanceof AccountError) throw error
      if (signal.aborted) throw new AccountError('timeout', '网关连接超时，请重试', 504)
      if (error instanceof SyntaxError) invalidResponse()
      throw new AccountError('network', '无法连接网关，请检查网络后重试', 502)
    }
  }
  async balance(key: string, signal = AbortSignal.timeout(this.timeout)): Promise<Balance> {
    const payload = await this.request('/api/v1/balances/current', key, signal)
    const row = payload?.data ?? payload
    if (!row || typeof row !== 'object') invalidResponse()
    const credits = amount(row.available_credits), rate = amount(row.credit_rate)
    if (rate <= 0 || !Number.isFinite(credits / rate)) invalidResponse()
    const field = (value: unknown) => {
      const text = typeof value === 'string' || typeof value === 'number' ? String(value) : ''
      return text.length <= 128 && !text.includes(key) ? text : ''
    }
    return { balance: amount(row.balance), available_credits: credits, credit_rate: rate,
      amount: credits / rate, currency: field(row.currency), symbol: field(row.symbol), status: field(row.status),
      subscription_type: field(row.subscription_type), billing_account_id: field(row.billing_account_id), tenant_id: field(row.tenant_id) }
  }
  async verify(key: string) {
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(this.timeout)])
    try {
      const [models, balance] = await Promise.all([this.request('/v1/models', key, signal), this.balance(key, signal)])
      if (!Array.isArray(models?.data)) invalidResponse()
      return { modelsCount: models.data.length, balance }
    } finally { controller.abort() }
  }
}
