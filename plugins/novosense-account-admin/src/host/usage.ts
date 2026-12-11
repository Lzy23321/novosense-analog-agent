import type { Usage } from '../types'

export interface Counters { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number }
export interface JournalEvent {
  seq: number; time: number; type: string
  data: { turn?: number; step?: number; model?: string; usage?: Counters
    stream?: { type: string; chunk?: { type: string; usage?: Counters } }[] }
}
export const emptyUsage = (): Usage => ({ totalInputTokens: 0, totalOutputTokens: 0,
  cacheReadTokens: 0, cacheWriteTokens: 0, activeMinutes: 0, lastActiveAt: null, daily: {}, models: {} })
export const count = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && x >= 0
export const dayOf = (ms: number) => new Date(ms + 8 * 3600000).toISOString().slice(0, 10)
const modelId = (v: unknown): v is string => typeof v === 'string' && /^[a-zA-Z0-9][\w.:/@+-]{0,159}$/.test(v)
  && !Object.hasOwn(Object.prototype, v) && !/^sk-/i.test(v)
export const isDay = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v)
export const isMap = (v: unknown, validKey: (k: string) => boolean): v is Record<string,number> =>
  !!v && typeof v === 'object' && !Array.isArray(v) && Object.entries(v).every(([k,n]) => validKey(k) && count(n))
export const validDate = (v: unknown): v is string | null => v === null || (typeof v === 'string' &&
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v) && Number.isFinite(Date.parse(v)))
export function validUsage(u: Usage): boolean {
  return !!u && count(u.totalInputTokens) && count(u.totalOutputTokens) && count(u.cacheReadTokens) &&
    count(u.cacheWriteTokens) && count(u.activeMinutes) && validDate(u.lastActiveAt) &&
    isMap(u.models, modelId) && isMap(u.daily, isDay)
}

interface Sample { turn: number; step: number; day: string; model: string; input: number; output: number; read: number; write: number }
interface State { usage: Usage; inherited: number; model: string; start: number | null; last: Sample | null }
export const initial = (inherited = 0): State => ({ usage: emptyUsage(), inherited, model: 'unknown', start: null, last: null })
function add(map: Record<string, number>, key: string, delta: number) {
  map[key] = (map[key] ?? 0) + delta
  if (map[key] === 0) delete map[key]
}
function settle(u: Usage, sample: Sample, sign: number) {
  u.totalInputTokens += sign * sample.input
  u.totalOutputTokens += sign * sample.output
  u.cacheReadTokens += sign * sample.read
  u.cacheWriteTokens += sign * sample.write
  const tokens = sign * (sample.input + sample.output)
  add(u.models, sample.model, tokens)
  add(u.daily, sample.day, tokens)
}
export function fold(s: State, event: JournalEvent): State {
  const { type, data, time } = event
  if (type === 'request/context') {
    const model = modelId(data.model) ? data.model : 'unknown'
    return model === s.model ? s : { ...s, model }
  }
  if (event.seq < s.inherited) return s
  if (type === 'turn/start' || type === 'turn/end') {
    const minutes = type === 'turn/end' && s.start !== null ? Math.max(0, time - s.start) / 60000 : 0
    return { ...s, start: type === 'turn/start' ? time : null, last: null,
      usage: { ...s.usage, activeMinutes: s.usage.activeMinutes + minutes, lastActiveAt: new Date(time).toISOString() } }
  }
  if (type === 'llm/retry-started') return s.last ? { ...s, last: null } : s
  if (type !== 'assistant/message' && type !== 'assistant/attempt') return s
  const raw = data.usage ?? data.stream?.findLast(r => r.type === 'chunk' && r.chunk?.type === 'usage')?.chunk?.usage
  if (!raw || !count(raw.inputTokens) || !count(raw.outputTokens)) return s
  const read = count(raw.cacheReadTokens) ? raw.cacheReadTokens : 0
  const write = count(raw.cacheWriteTokens) ? raw.cacheWriteTokens : 0
  const sample: Sample = { turn: data.turn ?? 0, step: data.step ?? 0, day: dayOf(time), model: s.model,
    input: raw.inputTokens + read + write, output: raw.outputTokens, read, write }
  const usage = { ...s.usage, models: { ...s.usage.models }, daily: { ...s.usage.daily }, lastActiveAt: new Date(time).toISOString() }
  if (s.last && s.last.turn === sample.turn && s.last.step === sample.step) settle(usage, s.last, -1)
  settle(usage, sample, 1)
  return { ...s, last: sample, usage }
}
export const projection = {
  key: 'novosenseAccountUsage', stateVersion: 1,
  stateSchema: { parse(s: State) {
    const last = s?.last
    if (!s || !count(s.inherited) || !modelId(s.model) || !validUsage(s.usage) || !(s.start === null || count(s.start)) ||
      !(last === null || (last && count(last.turn) && count(last.step) && isDay(last.day) && modelId(last.model) &&
      [last.input,last.output,last.read,last.write].every(count)))) throw new Error('Invalid usage checkpoint')
    return s
  } },
  init: (_header: unknown, inherited: number) => initial(inherited), apply: fold,
}
export function sumUsage(usages: Iterable<Usage>) {
  const sum = emptyUsage()
  let sessionsCount = 0
  for (const u of usages) {
    if (!u.lastActiveAt) continue
    sessionsCount++
    if (!sum.lastActiveAt || u.lastActiveAt > sum.lastActiveAt) sum.lastActiveAt = u.lastActiveAt
    for (const key of ['totalInputTokens','totalOutputTokens','cacheReadTokens','cacheWriteTokens','activeMinutes'] as const)
      sum[key] += u[key]
    for (const key of ['models', 'daily'] as const)
      for (const [k, n] of Object.entries(u[key])) add(sum[key], k, n)
  }
  return { ...sum, sessionsCount }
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
  constructor(private query: SessionQuery, private live: (id: string) => Usage | undefined) {}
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
          this.summaries.set(id, observation.events.reduce(fold, initial(observation.inheritedEventCount)).usage)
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
