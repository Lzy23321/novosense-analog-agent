export const dayMs = 86400000
export const dayOf = (ms: number) => new Date(ms + 8 * 3600000).toISOString().slice(0, 10)
export const shift = (day: string, days: number) => dayOf(Date.parse(day) + days * dayMs)
export const isDay = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)
  && Number.isFinite(Date.parse(v)) && dayOf(Date.parse(v)) === v
