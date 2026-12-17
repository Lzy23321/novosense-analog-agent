import { dayOf, dayMs, isDay, shift } from '../dates'
import type { DailyModelUsage, Member, ModelSummary, Overview, OverviewQuery, Snapshot, TokenParts, Totals } from '../types'
import { AccountError } from './gateway'
import { costCny, priceFor, unavailable } from './pricing'
import { tokens } from './usage'

export function range(query: OverviewQuery, now = Date.now()) {
  const to = query.to === undefined ? dayOf(now) : query.to
  const invalid = () => new AccountError('invalidRange', '请选择有效的日期范围', 400)
  if (!isDay(to)) throw invalid()
  const from = query.from === undefined ? shift(to, -6) : query.from
  if (!isDay(from) || from > to || Date.parse(to) - Date.parse(from) >= 3660 * dayMs ||
      (query.refreshPricing !== undefined && typeof query.refreshPricing !== 'boolean')) throw invalid()
  return { from, to }
}

function totals(): Totals {
  return { totalTokens:0, inputTokens:0, outputTokens:0, cacheReadTokens:0, cacheWriteTokens:0,
    pricedTokens:0, unpricedTokens:0, estimatedCostCny:0, hasUnpriced:false, estimated:false,
    incomplete:false, cacheHitRate:null }
}
function bucket(map: Map<string,ModelSummary>, model: string) {
  let result = map.get(model)
  if (!result) {
    result = { ...totals(), model, priced:true }
    map.set(model,result)
  }
  return result
}
function ranked(map: Map<string,ModelSummary>) {
  return [...map.values()].sort((a,b) => b.totalTokens - a.totalTokens || a.model.localeCompare(b.model))
}
type LegacyDetail = TokenParts & Partial<DailyModelUsage>
function accumulate(sum: Totals, n: number, detail?: LegacyDetail, estimated = false) {
  const cost = detail?.costCny
  const missing = cost == null ? n : detail?.unpricedTokens ?? (detail?.unpriced ? n : 0)
  sum.totalTokens += n
  sum.pricedTokens += n - missing
  sum.unpricedTokens += missing
  sum.hasUnpriced ||= missing > 0
  sum.incomplete ||= !detail
  sum.estimated ||= estimated
  sum.estimatedCostCny = sum.pricedTokens ? (sum.estimatedCostCny ?? 0) + (cost ?? 0) : null
  if (detail) {
    sum.inputTokens += detail.input
    sum.outputTokens += detail.output
    sum.cacheReadTokens += detail.cacheRead
    sum.cacheWriteTokens += detail.cacheWrite
  }
  const inputs = sum.inputTokens + sum.cacheReadTokens + sum.cacheWriteTokens
  sum.cacheHitRate = inputs && !sum.incomplete ? sum.cacheReadTokens / inputs : null
}

export function overview(rows: Snapshot[], now = Date.now(), query: OverviewQuery = {},
  pricing = unavailable(), base = ''): Overview {
  const {from,to} = range(query,now)
  const days = new Map<string, Totals & { date:string }>()
  for (let ms = Date.parse(from); ms <= Date.parse(to); ms += dayMs) {
    const date = dayOf(ms)
    days.set(date, { ...totals(), date })
  }
  const models = new Map<string,ModelSummary>()
  const kpis: Overview['kpis'] = { ...totals(), boundMembers:0, activeMembers:0, activeMinutes:0, averageCacheHitRate:null }
  const members = rows.map((row): Member => {
    const details = new Map<string,ModelSummary>()
    const { userId, displayName, uid, bound, keyTail } = row
    const member: Member = { ...totals(), userId, displayName, uid, bound, keyTail:bound ? keyTail.slice(-4) : '',
      activeMinutes:0, activityIncomplete:false, lastActiveAt:null, sessionsCount:0, mainModel:'', modelDetails:[] }
    const ids = Object.keys(row.models)
    for (const [date,day] of days) {
      const activity = row.dailyActivity?.[date]
      if (activity) {
        member.activeMinutes += activity.activeMinutes
        member.lastActiveAt = activity.lastActiveAt
      }
      const add = (id: string, n: number, usage?: LegacyDetail) => {
        if (!n) return
        const price = priceFor(pricing.models, id)
        const model = price?.id ?? id
        // An explicit null records an unpriced step. Only a missing field is a legacy record.
        let estimated = false
        if (usage && usage.costCny === undefined && !usage.unpriced) {
          usage = { ...usage, costCny:costCny(price, usage, false) }
          estimated = usage.costCny !== null
        }
        const local = bucket(details, model), global = bucket(models, model)
        for (const target of [day,kpis,member,local,global]) accumulate(target,n,usage,estimated)
        local.priced = !local.hasUnpriced
        global.priced = !global.hasUnpriced
      }
      let remaining = row.daily[date] ?? 0
      for (const [id,v] of Object.entries(row.dailyByModel?.[date] ?? {})) {
        const n = tokens(v)
        add(id,n,v)
        remaining -= n
      }
      if (remaining <= 0) continue
      // Never charge a day's total as one tiered request or allocate lifetime ratios to arbitrary dates.
      const fullDay = remaining === row.totalInputTokens + row.totalOutputTokens
      const input = row.totalInputTokens - row.cacheReadTokens - row.cacheWriteTokens
      if (fullDay && ids.length === 1 && input >= 0) {
        const parts = { input, output:row.totalOutputTokens, cacheRead:row.cacheReadTokens, cacheWrite:row.cacheWriteTokens }
        add(ids[0], remaining, parts)
      } else if (fullDay && Object.values(row.models).reduce((a,b) => a+b,0) === remaining) {
        for (const [id,n] of Object.entries(row.models)) add(id,n)
      } else add(ids.length === 1 ? ids[0] : 'unknown', remaining)
    }
    const latest = row.lastActiveAt && dayOf(Date.parse(row.lastActiveAt))
    if (latest && days.has(latest)) member.lastActiveAt = row.lastActiveAt
    if (row.sessionDays) {
      member.sessionsCount = Object.entries(row.sessionDays).reduce((n,[dates,count]) =>
        n + (dates.split(',').some(d => days.has(d)) ? count : 0),0)
    } else if (member.totalTokens || member.lastActiveAt) {
      member.sessionsCount = null
      member.activityIncomplete = true
    }
    if (Object.entries(row.daily).some(([date,n]) => n && days.has(date) && !row.dailyActivity?.[date])) {
      member.activityIncomplete = true
      member.sessionsCount = null
    }
    member.modelDetails = ranked(details)
    member.mainModel = member.modelDetails[0]?.model ?? ''
    if (bound) kpis.boundMembers++
    if (member.totalTokens || member.lastActiveAt) kpis.activeMembers++
    kpis.activeMinutes += member.activeMinutes
    return member
  }).sort((a,b) => b.totalTokens - a.totalTokens || a.userId.localeCompare(b.userId))
  const rates = members.flatMap(m => m.cacheHitRate === null ? [] : [m.cacheHitRate])
  if (rates.length) kpis.averageCacheHitRate = rates.reduce((s,n) => s+n, 0) / rates.length
  return { from,to,kpis,members,dailySeries:[...days.values()],modelBreakdown:ranked(models),pricing,
    fastHubAdminUrl:base + '/en/admin/analytics' }
}
