import type { ClvRef } from './types.ts'

const marker = '@clv['
const segment = /^[^/[\]\x00-\x1f\x7f]+$/u

export function formatClvLabel(ref: ClvRef): string {
  return [ref.library, ref.cell, ref.view].filter(value => value !== undefined).join('/')
}

export function formatClvMention(ref: ClvRef): string {
  const raw = marker + formatClvLabel(ref) + ']'
  if ((ref.view !== undefined && ref.cell === undefined) || !parseClvMention(raw)) {
    throw new TypeError('Invalid Virtuoso library, cell, or view name')
  }
  for (const name of [ref.library, ref.cell, ref.view]) {
    if (name !== undefined && !segment.test(name)) throw new TypeError('Invalid CLV name: ' + name)
  }
  return raw
}

export function parseClvMention(raw: string): ClvRef | undefined {
  if (!raw.startsWith(marker) || !raw.endsWith(']')) return undefined
  const parts = raw.slice(marker.length, -1).split('/')
  if (parts.length > 3 || parts.some(part => !segment.test(part) || part.trim() !== part)) return undefined
  const [library, cell, view] = parts
  return { library, ...(cell === undefined ? {} : { cell }), ...(view === undefined ? {} : { view }) }
}

export function nextClvMention(text: string, from = 0): { start: number; end: number; raw: string; ref: ClvRef } | undefined {
  let start = text.indexOf(marker, from)
  while (start !== -1) {
    const close = text.indexOf(']', start + marker.length)
    if (close === -1) return undefined
    const next = text.indexOf(marker, start + marker.length)
    if (next === -1 || next > close) {
      const end = close + 1
      const raw = text.slice(start, end)
      const ref = parseClvMention(raw)
      if (ref) return { start, end, raw, ref }
    }
    start = next
  }
  return undefined
}
