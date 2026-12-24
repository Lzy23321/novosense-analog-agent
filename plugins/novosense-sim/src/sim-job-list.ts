import { terminal, type Job } from './sim-job-store.ts'

// ICU also understands numeric offsets and legacy Java abbreviations such as
// CST. The three-letter names below are actual tzdb zones or backward links.
const shortZone = /^(CET|EET|EST|GMT|HST|MET|MST|PRC|ROC|ROK|UCT|UTC|WET)$/i
export function jobCalendar(timeZone: string) {
  if (/^[+-]|^SystemV\//i.test(timeZone) || (timeZone.length === 3 && !shortZone.test(timeZone))) return
  try {
    return new Intl.DateTimeFormat('sv-SE', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
  } catch (error) {
    if (!(error instanceof RangeError)) throw error
    return undefined
  }
}

export function todayWindow(explicit?: string, session?: string | null, now = Date.now()) {
  const timeZone = explicit ?? session ?? Intl.DateTimeFormat().resolvedOptions().timeZone
  if (!timeZone) throw Error('会话时区不唯一或不可用，请指定 time_zone')
  const calendar = jobCalendar(timeZone)
  if (!calendar) throw Error('无效的 time_zone，请使用 UTC 或 IANA 时区')
  const date = calendar.format(now)
  // Find each boundary independently. A local day can start after midnight
  // or last 23/25 hours. Run IDs and IANA transitions have second precision.
  const second = Math.floor(now / 1000)
  const boundary = (side: 'start' | 'end') => {
    const start = side === 'start'
    let lo = start ? second - 48 * 3600 : second
    let hi = start ? second : second + 48 * 3600
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2)
      if ((calendar.format(mid * 1000) === date) === start) hi = mid
      else lo = mid
    }
    return hi * 1000
  }
  const start = boundary('start')
  const end = boundary('end')
  const stamp = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace(/[-:]/g, '') + 'Z'
  return {
    range: {
      from_date: stamp(start).slice(0, 8),
      to_date: stamp(end - 1).slice(0, 8),
      from_stamp: stamp(start),
      before_stamp: stamp(end),
    },
    info: {
      period: 'today',
      time_zone: calendar.resolvedOptions().timeZone,
      time_zone_source: explicit ? 'explicit' : session ? 'session' : 'host',
      local_date: date,
      start_utc: new Date(start).toISOString(),
      end_utc_exclusive: new Date(end).toISOString(),
    },
  }
}

export type Summary = { run_id: string; created_at: string; [key: string]: unknown }

function singleRow(row: Summary) {
  const { engine, run_id, created_at, workspace, execution, mode, queue, status, design, history,
    execution_outcome, verification_state } = row
  return {
    kind: 'run', engine, run_id, created_at, workspace, execution, mode, queue, status, design, history,
    execution_outcome, verification_state,
  }
}

function batchRow(job: Job, batch_id: string) {
  return {
    kind: 'batch' as const,
    engine: 'spectre' as const,
    batch_id,
    created_at: job.created_at,
    workspace: job.workspace,
    execution: job.execution,
    mode: job.mode,
    queue: job.queue,
    total: 0,
    completed: 0,
    failed: 0,
    cancelled: 0,
    status_counts: {} as Partial<Record<Job['status'], number>>,
  }
}
type BatchRow = ReturnType<typeof batchRow>
type Row = Summary | BatchRow
const key = (r: Row) => 'run_id' in r ? r.run_id : r.batch_id
const newest = (a: Row, b: Row) =>
  Date.parse(b.created_at) - Date.parse(a.created_at) || key(b).localeCompare(key(a))

export class HistoryPage {
  private readonly rows: Row[] = []
  private readonly batches = new Map<string, BatchRow>()
  private singles = 0
  private readonly keep: number
  constructor(private readonly query: { offset: number; limit: number; view?: 'summary' }) {
    this.keep = query.offset + query.limit
  }

  private retain(row: Row) {
    this.rows.push(row)
    // Keep only page candidates, but never evict an unfinished aggregate.
    if (this.rows.length >= Math.max(256, this.keep * 2)) this.rows.sort(newest).length = this.keep
  }

  addRun(row: Summary) {
    this.singles++
    this.retain(this.query.view ? singleRow(row) : row)
  }

  addBatchMember(job: Job, id: string) {
    let row = this.batches.get(id)
    if (!row) {
      row = batchRow(job, id)
      this.batches.set(id, row)
    }
    row.total++
    row.status_counts[job.status] = (row.status_counts[job.status] ?? 0) + 1
    if (job.status === 'ok') row.completed++
    else if (job.status === 'cancelled') row.cancelled++
    else if (terminal(job)) row.failed++
    if (Date.parse(job.created_at) < Date.parse(row.created_at)) row.created_at = job.created_at
  }

  result() {
    const { offset, view } = this.query
    const single_count = this.singles
    const batch_count = this.batches.size
    let run_count = single_count
    for (const row of this.batches.values()) run_count += row.total
    const rows = [...this.rows, ...this.batches.values()]
    return {
      total: single_count + batch_count,
      offset,
      jobs: rows.sort(newest).slice(offset, this.keep),
      ...(view ? { view, run_count, single_count, batch_count } : {}),
    }
  }
}
