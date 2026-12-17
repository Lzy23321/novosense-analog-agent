import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { open, rename, unlink } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import type { Price, Pricing, Rates, TokenParts } from '../types'
import type { Gateway } from './gateway'
import { count, modelId, record } from './validation'

const MAX_CACHE_BYTES = 2 * 1024 * 1024
const MAX_MODELS = 2000
const MAX_TIERS = 32
const MAX_ALIASES = 64
const MAX_VERSIONS = 32
const invalid = (): never => { throw new Error('Invalid pricing catalog') }
const keys = ['input','output','cacheRead','cacheWrite'] as const
const fields = { input:'input', output:'output', cacheRead:'cache_read', cacheWrite:'cache_write',
  cacheWrite1h:'cache_write_1h', cacheWrite12h:'cache_write_12h' }
function rates(row: Record<string, unknown>, prefix: string, base?: Rates): Rates {
  const result = {} as Rates
  for (const key of Object.keys(fields) as (keyof Rates)[]) {
    const n = row[prefix + fields[key] + '_per_1m']
    result[key] = n === undefined ? base?.[key] ?? null : n === null || count(n) ? n : invalid()
  }
  return result
}

// Retain only public identifiers and price fields in the cache and administrator response.
export function parseModels(payload: unknown): Price[] {
  if (!Array.isArray(payload) || !payload.length || payload.length > MAX_MODELS) invalid()
  const models: Price[] = []
  for (const row of payload as unknown[]) {
    if (!record(row) || !modelId(row.canonical_id)) return invalid()
    if (row.status !== undefined && row.status !== 'active') continue
    const base = rates(row, 'pricing_')
    const tiers = row.request_pricing_tiers ?? []
    if (!Array.isArray(tiers) || tiers.length > MAX_TIERS) return invalid()
    const aliases = Array.isArray(row.aliases) ? row.aliases.filter(modelId).slice(0, MAX_ALIASES) : []
    models.push({ id:row.canonical_id, aliases,
      ...base, tiers:tiers.map(t => {
        if (!record(t) || !count(t.above_input_tokens)) return invalid()
        return { above:t.above_input_tokens, ...rates(t, '', base) }
      }).sort((a,b) => a.above - b.above) })
  }
  if (!models.length || new Set(models.map(m => m.id)).size !== models.length) return invalid()
  return models.sort((a,b) => a.id.localeCompare(b.id))
}

export function priceFor(models: Price[], id: string) {
  for (const candidate of [id, id.slice(id.indexOf('/') + 1)]) {
    const exact = models.find(m => m.id === candidate)
    if (exact) return exact
  }
  for (const candidate of [id, id.slice(id.indexOf('/') + 1)]) {
    const matches = models.filter(m => m.aliases.includes(candidate))
    if (matches.length === 1) return matches[0]
  }
}
export function costCny(price: Price | undefined, usage: TokenParts, perRequest = true) {
  if (!price) return null
  const total = usage.input + usage.cacheRead + usage.cacheWrite
  // A legacy daily aggregate cannot identify individual long-context requests.
  const rate = (perRequest && price.tiers.findLast(t => total > t.above)) || price
  let sum = 0
  for (const key of keys) {
    if (!usage[key]) continue
    const value = rate[key]
    if (value === null) return null
    sum += value * usage[key]
  }
  return sum / 1e6
}

export const unavailable = (): Pricing => ({ source:'unavailable', currency:'CNY', syncedAt:null, models:[] })
interface Version { since: number; models: Price[] }
function cachedRates(value: unknown) {
  if (!record(value)) return invalid()
  const result = {} as Rates
  for (const k of Object.keys(fields) as (keyof Rates)[]) {
    const n = value[k]
    result[k] = n === null || count(n) ? n : invalid()
  }
  return result
}
function cachedVersion(value: unknown): Version {
  if (!record(value) || !count(value.since) || !Array.isArray(value.models) || !value.models.length || value.models.length > MAX_MODELS) return invalid()
  return { since:value.since, models:value.models.map(m => {
    if (!record(m) || !modelId(m.id) || !Array.isArray(m.aliases) || m.aliases.length > MAX_ALIASES
      || !m.aliases.every(modelId) || !Array.isArray(m.tiers) || m.tiers.length > MAX_TIERS)
      return invalid()
    return { id:m.id, aliases:m.aliases, ...cachedRates(m), tiers:m.tiers.map(t => {
      if (!record(t) || !count(t.above)) return invalid()
      return { above:t.above, ...cachedRates(t) }
    }) }
  }) }
}

export class PricingStore {
  private versions: Version[] = []
  private current = unavailable()
  private expires = 0
  private pending?: Promise<Pricing>
  private file?: string
  private controller = new AbortController()
  constructor(private gateway: Gateway, home = process.env.DSH_HOME, private warn?: (message: string) => void) {
    if (home && isAbsolute(home)) this.file = join(home, 'novosense-fasthub-pricing-cache.json')
  }
  // Keep changes only. Cold journal replays must use the same rates after a restart.
  at(time: number) { return (this.versions.findLast(v => v.since <= time) ?? this.versions[0])?.models ?? [] }
  async dispose() {
    this.controller.abort()
    await this.pending
  }
  get(force = false): Promise<Pricing> {
    if (this.pending) return this.pending
    if (!force && Date.now() < this.expires) return Promise.resolve(this.current)
    this.pending = this.refresh().finally(() => { this.pending = undefined })
    return this.pending
  }
  private async load(file: string) {
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = await handle.stat()
      if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) || stat.size > MAX_CACHE_BYTES) return invalid()
      const buf = Buffer.alloc(stat.size + 1)
      let offset = 0
      while (offset < buf.length) {
        const { bytesRead } = await handle.read(buf, offset, buf.length - offset)
        if (!bytesRead) break
        offset += bytesRead
      }
      if (offset > MAX_CACHE_BYTES || offset !== stat.size) return invalid()
      const data = JSON.parse(buf.subarray(0, offset).toString('utf8'))
      if (data.base !== this.gateway.base || data.currency !== 'CNY' || !Array.isArray(data.versions)
        || !data.versions.length || data.versions.length > MAX_VERSIONS
        || typeof data.syncedAt !== 'string' || !Number.isFinite(Date.parse(data.syncedAt))) return invalid()
      this.versions = data.versions.map(cachedVersion)
      this.current = { source:'cache', currency:'CNY', syncedAt:data.syncedAt, models:this.versions.at(-1)!.models }
    } finally { await handle.close() }
  }
  private async save(file: string) {
    const encode = (versions: Version[]) => JSON.stringify({
      base: this.gateway.base, currency: 'CNY', syncedAt: this.current.syncedAt, versions,
    })
    let kept = this.versions.slice(-MAX_VERSIONS)
    let serialized = encode(kept)
    while (Buffer.byteLength(serialized, 'utf8') > MAX_CACHE_BYTES && kept.length > 1) {
      kept = kept.slice(1)
      serialized = encode(kept)
    }
    if (Buffer.byteLength(serialized, 'utf8') > MAX_CACHE_BYTES) {
      this.warn?.('本地单价缓存超出体积上限，已保留原有缓存')
      return
    }
    this.versions = kept
    const tmp = file + '.' + randomUUID() + '.tmp'
    const handle = await open(tmp, 'wx', 0o600)
    try {
      try {
        await handle.writeFile(serialized)
        await handle.sync()
      } finally { await handle.close() }
      await rename(tmp, file)
    } catch (error) {
      await unlink(tmp).catch(e => { if (e.code !== 'ENOENT') throw e })
      throw error
    }
  }
  private async refresh() {
    if (!this.versions.length && this.file) {
      await this.load(this.file).catch(e => { if (e.code !== 'ENOENT') this.warn?.('本地单价缓存不可用，将重新同步') })
    }
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, this.controller.signal, AbortSignal.timeout(this.gateway.timeout)])
    try {
      const [config, payload] = await Promise.all([this.gateway.publicPricing(signal), this.gateway.publicModels(signal)])
      if (!record(config) || config.currency !== 'CNY') invalid()
      const models = parseModels(payload)
      const now = Date.now()
      if (JSON.stringify(models) !== JSON.stringify(this.current.models)) {
        this.versions.push({ since:now, models })
        if (this.versions.length > MAX_VERSIONS) this.versions = this.versions.slice(-MAX_VERSIONS)
      }
      this.current = { source:'live', currency:'CNY', syncedAt:new Date(now).toISOString(), models }
      this.expires = now + 600000
      if (this.file) await this.save(this.file).catch(() => this.warn?.('无法写入本地单价缓存，请检查目录权限'))
    } catch {
      this.expires = Date.now() + 60000
      this.current = this.versions.length ? { ...this.current, source:'cache' } : unavailable()
    } finally { controller.abort() }
    return this.current
  }
}
