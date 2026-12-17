import type { DailyModelUsage, Price, TokenParts, Usage } from '../types'
import { dayOf, dayMs, isDay, shift } from '../dates'
import { count, modelId, record } from './validation'
import { costCny, priceFor } from './pricing'
export { dayOf, isDay, count }

export interface Counters { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number }
export interface JournalEvent {
  seq: number; time: number; type: string
  data: { turn?: number; step?: number; model?: string; usage?: Counters
    stream?: { type: string; chunk?: { type: string; usage?: Counters } }[] }
}
export const emptyUsage = (): Usage => ({ totalInputTokens: 0, totalOutputTokens: 0,
  cacheReadTokens: 0, cacheWriteTokens: 0, activeMinutes: 0, lastActiveAt: null, daily: {}, models: {}, dailyByModel:{}, dailyActivity:{}, totalCostCny:0, unpricedTokens:0 })
export const isMap = (v: unknown, validKey: (k: string) => boolean): v is Record<string,number> =>
  !!v && typeof v === 'object' && !Array.isArray(v) && Object.entries(v).every(([k,n]) => validKey(k) && count(n))
export const validDate = (v: unknown): v is string | null => v === null || (typeof v === 'string' &&
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v) && Number.isFinite(Date.parse(v)))
export const tokens = (u: TokenParts) => u.input + u.output + u.cacheRead + u.cacheWrite
function validDetail(v: unknown): v is DailyModelUsage {
  if (!record(v) || ![v.input,v.output,v.cacheRead,v.cacheWrite].every(count)) return false
  const total = Number(v.input) + Number(v.output) + Number(v.cacheRead) + Number(v.cacheWrite)
  if (v.costCny !== undefined && v.costCny !== null && !count(v.costCny)) return false
  if (v.unpriced !== undefined && typeof v.unpriced !== 'boolean') return false
  if (v.unpricedTokens !== undefined && (!count(v.unpricedTokens) || v.unpricedTokens > total)) return false
  if (v.costCny === null && v.unpriced === false) return false
  if (v.costCny === null && total > 0 && v.unpricedTokens !== undefined && v.unpricedTokens !== total) return false
  if (v.unpriced === false && typeof v.unpricedTokens === 'number' && v.unpricedTokens > 0) return false
  if (v.unpriced === true && total > 0 && v.unpricedTokens === 0) return false
  return true
}
function consistentDailyByModel(u: Usage): boolean {
  if (u.dailyByModel === undefined) return true
  if (!record(u.dailyByModel)) return false
  let sumInput = 0, sumUncached = 0, sumOutput = 0, sumCacheRead = 0, sumCacheWrite = 0, sumUnpriced = 0, sumCostCny = 0
  for (const [day, models] of Object.entries(u.dailyByModel)) {
    if (!isDay(day) || !record(models)) return false
    let dayTokens = 0
    for (const [id, v] of Object.entries(models)) {
      if (!modelId(id) || !validDetail(v)) return false
      const n = tokens(v)
      dayTokens += n
      sumUncached += v.input
      sumInput += v.input + v.cacheRead + v.cacheWrite
      sumOutput += v.output
      sumCacheRead += v.cacheRead
      sumCacheWrite += v.cacheWrite
      sumCostCny += v.costCny ?? 0
      sumUnpriced += v.unpricedTokens ?? (v.costCny === null || v.unpriced ? n : 0)
    }
    if (dayTokens > (u.daily[day] ?? 0)) return false
  }
  const uncachedBudget = u.totalInputTokens - u.cacheReadTokens - u.cacheWriteTokens
  if (sumInput > u.totalInputTokens || sumUncached > uncachedBudget || sumOutput > u.totalOutputTokens
    || sumCacheRead > u.cacheReadTokens || sumCacheWrite > u.cacheWriteTokens) return false
  if (u.unpricedTokens !== undefined && sumUnpriced > u.unpricedTokens) return false
  if (u.totalCostCny !== undefined && sumCostCny > u.totalCostCny + 1e-6 * Math.max(1, u.totalCostCny)) return false
  return true
}
export function validUsage(u: Usage): boolean {
  return !!u && count(u.totalInputTokens) && count(u.totalOutputTokens) && count(u.cacheReadTokens) &&
    count(u.cacheWriteTokens) && (u.cacheReadTokens + u.cacheWriteTokens <= u.totalInputTokens) &&
    count(u.activeMinutes) && validDate(u.lastActiveAt) &&
    isMap(u.models, modelId) && isMap(u.daily, isDay) &&
    (u.totalCostCny === undefined || count(u.totalCostCny)) && (u.unpricedTokens === undefined || count(u.unpricedTokens)) &&
    consistentDailyByModel(u) &&
    (u.dailyActivity === undefined || (record(u.dailyActivity) && Object.entries(u.dailyActivity).every(([day,v]) =>
      isDay(day) && record(v) && count(v.activeMinutes) && !!v.lastActiveAt && validDate(v.lastActiveAt)))) &&
    (u.sessionDays === undefined || isMap(u.sessionDays, days => days.split(',').every(isDay)))
}

// Keep only known fields, including inside nested maps from other users' JSON.
export function recentDetails(u: Usage, now: number) {
  const today = dayOf(now), from = shift(today, -89)
  const recent = (day: string) => day >= from && day <= today
  const result: Pick<Usage, 'dailyByModel' | 'dailyActivity' | 'sessionDays'> = {}
  if (u.dailyByModel) {
    result.dailyByModel = {}
    for (const [day, models] of Object.entries(u.dailyByModel)) if (recent(day)) {
      const group = result.dailyByModel[day] = {} as Record<string, DailyModelUsage>
      for (const [id, v] of Object.entries(models)) {
        const { input, output, cacheRead, cacheWrite, costCny, unpriced, unpricedTokens } = v
        group[id] = { input, output, cacheRead, cacheWrite, costCny, unpriced, unpricedTokens }
      }
    }
  }
  if (u.dailyActivity) {
    result.dailyActivity = {}
    for (const [day,{activeMinutes,lastActiveAt}] of Object.entries(u.dailyActivity))
      if (recent(day)) result.dailyActivity[day] = { activeMinutes, lastActiveAt }
  }
  if (u.sessionDays) {
    result.sessionDays = {}
    for (const [days,n] of Object.entries(u.sessionDays)) {
      const kept = days.split(',').filter(recent).join(',')
      if (kept) add(result.sessionDays, kept, n)
    }
  }
  return result
}

interface Sample extends TokenParts { turn: number; step: number; day: string; model: string; costCny: number | null }
interface State { usage: Usage; inherited: number; model: string; start: number | null; last: Sample | null }
export const initial = (inherited = 0): State => ({ usage: emptyUsage(), inherited, model: 'unknown', start: null, last: null })
function add(map: Record<string, number>, key: string, delta: number) {
  map[key] = (map[key] ?? 0) + delta
  if (map[key] === 0) delete map[key]
}
function mergeDetail(u: Usage, day: string, model: string, v: DailyModelUsage, sign = 1) {
  const group = u.dailyByModel![day] ??= {}
  const old = group[model]
  const unpricedTokens = (old?.unpricedTokens ?? 0) + sign * (v.unpricedTokens ?? (v.costCny == null ? tokens(v) : 0))
  const next: DailyModelUsage = {
    input:(old?.input ?? 0) + sign * v.input, output:(old?.output ?? 0) + sign * v.output,
    cacheRead:(old?.cacheRead ?? 0) + sign * v.cacheRead, cacheWrite:(old?.cacheWrite ?? 0) + sign * v.cacheWrite,
    costCny:Math.max(0, (old?.costCny ?? 0) + sign * (v.costCny ?? 0)),
  }
  if (unpricedTokens) {
    next.unpriced = true
    next.unpricedTokens = unpricedTokens
    if (unpricedTokens === tokens(next)) next.costCny = null
  }
  if (tokens(next)) group[model] = next
  else {
    delete group[model]
    if (!Object.keys(group).length) delete u.dailyByModel![day]
  }
}
function settle(u: Usage, sample: Sample, sign: number) {
  u.totalInputTokens += sign * (sample.input + sample.cacheRead + sample.cacheWrite)
  u.totalOutputTokens += sign * sample.output
  u.cacheReadTokens += sign * sample.cacheRead
  u.cacheWriteTokens += sign * sample.cacheWrite
  const delta = sign * tokens(sample)
  add(u.models, sample.model, delta)
  add(u.daily, sample.day, delta)
  u.totalCostCny = Math.max(0, (u.totalCostCny ?? 0) + sign * (sample.costCny ?? 0))
  if (sample.costCny === null) u.unpricedTokens = (u.unpricedTokens ?? 0) + delta
  u.dailyByModel![sample.day] = { ...u.dailyByModel![sample.day] }
  mergeDetail(u, sample.day, sample.model, sample, sign)
}
function activity(u: Usage, time: number, start = time) {
  const lastActiveAt = new Date(time).toISOString(), dailyActivity = { ...u.dailyActivity }
  // Use an exclusive upper bound for previous days so the midnight split loses no milliseconds.
  for (let end = time, previous = false; ; previous = true) {
    const last = end === time && !previous ? end : end - 1
    const day = dayOf(last)
    const midnight = Date.parse(day) - dayMs / 3
    const minutes = Math.max(0, end - Math.max(start, midnight)) / 60000
    dailyActivity[day] = { activeMinutes:(dailyActivity[day]?.activeMinutes ?? 0) + minutes,
      lastActiveAt:new Date(last).toISOString() }
    if (start >= midnight) break
    end = midnight
  }
  return { ...u, dailyActivity, lastActiveAt, activeMinutes:u.activeMinutes + Math.max(0,time-start) / 60000 }
}
export function fold(s: State, event: JournalEvent): State { return foldPriced(s, event, []) }
export function foldPriced(s: State, event: JournalEvent, prices: Price[]): State {
  const { type, data, time } = event
  if (type === 'request/context') {
    const model = modelId(data.model) ? data.model : 'unknown'
    return model === s.model ? s : { ...s, model }
  }
  if (event.seq < s.inherited) return s
  if (type === 'turn/start' || type === 'turn/end') {
    const start = type === 'turn/end' ? s.start ?? time : time
    return { ...s, start: type === 'turn/start' ? time : null, last: null,
      usage:activity(s.usage, time, start) }
  }
  if (type === 'llm/retry-started') return s.last ? { ...s, last: null } : s
  if (type !== 'assistant/message' && type !== 'assistant/attempt') return s
  const raw = data.usage ?? data.stream?.findLast(r => r.type === 'chunk' && r.chunk?.type === 'usage')?.chunk?.usage
  if (!raw || !count(raw.inputTokens) || !count(raw.outputTokens)) return s
  const read = count(raw.cacheReadTokens) ? raw.cacheReadTokens : 0
  const write = count(raw.cacheWriteTokens) ? raw.cacheWriteTokens : 0
  const parts = { input:raw.inputTokens, output:raw.outputTokens, cacheRead:read, cacheWrite:write }
  const sample: Sample = { turn: data.turn ?? 0, step: data.step ?? 0, day: dayOf(time), model: s.model,
    ...parts, costCny:costCny(priceFor(prices, s.model), parts) }
  const usage = { ...activity(s.usage,time), models:{ ...s.usage.models }, daily:{ ...s.usage.daily },
    dailyByModel:{ ...s.usage.dailyByModel } }
  if (s.last && s.last.turn === sample.turn && s.last.step === sample.step) settle(usage, s.last, -1)
  settle(usage, sample, 1)
  return { ...s, last: sample, usage }
}
export const projection = {
  key: 'novosenseAccountUsage', stateVersion: 2,
  stateSchema: { parse(s: State) {
    const last = s?.last
    if (!s || !count(s.inherited) || !modelId(s.model) || !validUsage(s.usage) || !s.usage.dailyByModel || !s.usage.dailyActivity || !(s.start === null || count(s.start)) ||
      !(last === null || (last && count(last.turn) && count(last.step) && isDay(last.day) && modelId(last.model) &&
      validDetail(last) && (last.costCny === null || count(last.costCny))))) throw new Error('Invalid usage checkpoint')
    return s
  } },
  init: (_header: unknown, inherited: number) => initial(inherited), apply: fold,
}
export function sumUsage(usages: Iterable<Usage>, now = Date.now()) {
  const sessionDays: Record<string, number> = {}
  const sum = emptyUsage()
  let sessionsCount = 0
  for (const u of usages) {
    if (!u.lastActiveAt) continue
    sessionsCount++
    const recent = recentDetails(u, now)
    const days = Object.keys(recent.dailyActivity ?? {}).sort().join(',')
    if (days) add(sessionDays, days, 1)
    for (const [day, v] of Object.entries(recent.dailyActivity ?? {})) {
      const prev = sum.dailyActivity![day]
      sum.dailyActivity![day] = { activeMinutes:v.activeMinutes + (prev?.activeMinutes ?? 0),
        lastActiveAt:prev && prev.lastActiveAt > v.lastActiveAt ? prev.lastActiveAt : v.lastActiveAt }
    }
    for (const [day, models] of Object.entries(recent.dailyByModel ?? {}))
      for (const [model,v] of Object.entries(models)) mergeDetail(sum, day, model, v)
    sum.totalCostCny! += u.totalCostCny ?? 0
    sum.unpricedTokens! += u.unpricedTokens ?? 0
    if (!sum.lastActiveAt || u.lastActiveAt > sum.lastActiveAt) sum.lastActiveAt = u.lastActiveAt
    for (const key of ['totalInputTokens','totalOutputTokens','cacheReadTokens','cacheWriteTokens','activeMinutes'] as const)
      sum[key] += u[key]
    for (const key of ['models', 'daily'] as const)
      for (const [k, n] of Object.entries(u[key])) add(sum[key], k, n)
  }
  return { ...sum, sessionsCount, ...(sessionsCount ? { sessionDays } : {}) }
}

export interface SessionQuery {
  listSessions(signal?: AbortSignal): Promise<{header:{id:string}; formatStatus?: string}[]>
  observeSession(id: string, options: { signal: AbortSignal; projectionMode: 'none' }): Promise<{
    inheritedEventCount: number; events: readonly JournalEvent[]; [Symbol.dispose](): void
  }>
}
// Cold sessions are folded once at startup. Later turns refresh their own session only.
export class UsageSource {
  private summaries = new Map<string, Usage>()
  private dirty = new Set<string>()
  private loaded = false
  constructor(private query: SessionQuery, private live: (id: string) => Usage | undefined,
    private apply = fold) {}
  mark(id: string) { this.dirty.add(id) }
  async read(signal: AbortSignal) {
    const remaining = new Set(this.dirty)
    this.dirty.clear()
    try {
      if (!this.loaded) for (const row of await this.query.listSessions(signal)) {
        if (row.formatStatus !== 'migration-required' && !this.summaries.has(row.header.id)) remaining.add(row.header.id)
      }
      for (const id of remaining) {
        signal.throwIfAborted()
        const live = this.live(id)
        if (live) {
          this.summaries.set(id, live)
          remaining.delete(id)
          continue
        }
        let observation: Awaited<ReturnType<SessionQuery['observeSession']>>
        try {
          observation = await this.query.observeSession(id, { signal, projectionMode: 'none' })
        } catch (error) {
          if (error instanceof Error && 'code' in error && error.code === 'SESSION_QUERY_SESSION_NOT_FOUND') {
            this.summaries.delete(id)
            remaining.delete(id)
            continue
          }
          throw error
        }
        try {
          this.summaries.set(id, observation.events.reduce(this.apply, initial(observation.inheritedEventCount)).usage)
        } finally { observation[Symbol.dispose]() }
        remaining.delete(id)
      }
      this.loaded = true
      return sumUsage(this.summaries.values())
    } catch (error) {
      for (const id of remaining) this.dirty.add(id)
      throw error
    }
  }
}
