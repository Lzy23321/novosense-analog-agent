import type { Balance } from '../types'

export class AccountError extends Error {
  constructor(readonly code: string, message: string, readonly status: number) { super(message) }
}
const MAX_SMALL_RESPONSE_BYTES = 512 * 1024
const MAX_MODELS_RESPONSE_BYTES = 4 * 1024 * 1024

function invalidResponse(): never {
  throw new AccountError('invalidResponse', '网关返回的数据不完整，请重试', 502)
}
async function readJsonLimited(res: Response, maxBytes: number): Promise<unknown> {
  const headerLen = res.headers.get('content-length')
  if (headerLen && Number(headerLen) > maxBytes) {
    await res.body?.cancel()
    invalidResponse()
  }
  if (!res.body) {
    const text = await res.text()
    if (Buffer.byteLength(text, 'utf8') > maxBytes) invalidResponse()
    return JSON.parse(text)
  }
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel()
        invalidResponse()
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return JSON.parse(Buffer.concat(chunks, total).toString('utf8'))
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
  private async request(path: string, key: string | undefined, signal: AbortSignal, maxBytes = MAX_SMALL_RESPONSE_BYTES) {
    try {
      const res = await fetch(this.base + path, { headers: key ? { Authorization: 'Bearer ' + key } : undefined, redirect: 'error', signal })
      if (!res.ok) {
        await res.body?.cancel()
        if (key && res.status === 401) throw new AccountError('invalidKey', 'API Key 无效，请检查后重试', 401)
        throw new AccountError('gatewayError', '网关请求失败，请稍后重试', 502)
      }
      return await readJsonLimited(res, maxBytes)
    } catch (error) {
      if (error instanceof AccountError) throw error
      if (signal.aborted) throw new AccountError('timeout', '网关连接超时，请重试', 504)
      if (error instanceof SyntaxError) invalidResponse()
      throw new AccountError('network', '无法连接网关，请检查网络后重试', 502)
    }
  }
  publicPricing(signal = AbortSignal.timeout(this.timeout)): Promise<unknown> {
    return this.request('/api/v1/public/pricing', undefined, signal, MAX_SMALL_RESPONSE_BYTES)
  }
  publicModels(signal = AbortSignal.timeout(this.timeout)): Promise<unknown> {
    return this.request('/api/v1/public/models', undefined, signal, MAX_MODELS_RESPONSE_BYTES)
  }
  async balance(key: string, signal = AbortSignal.timeout(this.timeout)): Promise<Balance> {
    const payload = await this.request('/api/v1/balances/current', key, signal)
    const raw = payload && typeof payload === 'object' && 'data' in payload
      ? (payload as { data?: unknown }).data ?? payload
      : payload
    if (!raw || typeof raw !== 'object') invalidResponse()
    const row = raw as Record<string, unknown>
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
      const [models, balance] = await Promise.all([this.request('/v1/models', key, signal, MAX_MODELS_RESPONSE_BYTES), this.balance(key, signal)])
      const list = models && typeof models === 'object' && 'data' in models ? (models as { data?: unknown }).data : undefined
      if (!Array.isArray(list)) invalidResponse()
      return { modelsCount: list.length, balance }
    } finally { controller.abort() }
  }
}
