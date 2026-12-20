export const pluginId = 'novosense-prompt-polish'
export const endpoint = '/' + pluginId + '/api/polish'
export const maxDraft = 8000
export type Style = 'concise' | 'engineering'
export interface RequestData {
  sessionId: string
  draft: string
  refs: string[]
  style: Style
}
export interface Suggestion {
  intent: string
  enhanced_prompt: string
  missing_specs: { field: string; question: string }[]
  changed: boolean
}
export type Warning = 'references' | 'values' | 'corners' | 'dimensions' | 'boundary' | 'actions' | 'missing' | 'inconsistent' | 'device'
export interface Result extends Suggestion {
  validation: { ok: boolean; warnings: Warning[] }
  model: string
  elapsedMs: number
  tokens?: number
}

const mention = /@clv\[[^/[\]\x00-\x1f\x7f]+(?:\/[^/[\]\x00-\x1f\x7f]+){0,2}\]/gu
const marker = /\[\[REF_(\d+)\]\]/g
export function protect(text: string) {
  const refs: string[] = []
  const draft = text.replace(mention, raw => '[[REF_' + (refs.push(raw) - 1) + ']]')
  return { draft, refs }
}
export function intact(text: string, refs: string[]) {
  const ids = text.match(marker) ?? []
  return ids.length === refs.length && ids.every((id, i) => id === '[[REF_' + i + ']]') &&
    !/\[\[\s*ref|@clv\[|\ufffc/i.test(text.replace(marker, ''))
}
export function restore(text: string, refs: string[]) {
  return text.replace(marker, (raw, i) => refs[Number(i)] ?? raw)
}
export function validRequest(value: unknown): value is RequestData {
  if (!value || typeof value !== 'object') return false
  const { sessionId, draft, refs, style } = value as RequestData
  return typeof sessionId === 'string' && !!sessionId.trim() && sessionId.length <= 200 &&
    (style === 'concise' || style === 'engineering') &&
    typeof draft === 'string' && !!draft.trim() && draft.length <= maxDraft &&
    Array.isArray(refs) && refs.length <= 64 &&
    refs.every(ref => typeof ref === 'string' && ref.length <= 800 && protect(ref).refs[0] === ref) &&
    intact(draft, refs) && restore(draft, refs).length <= maxDraft
}

export function sensitive(text: string) {
  return /(?:api[-_ ]?key|access[-_ ]?(?:key|token)|token|secret|password|passwd|authorization|密钥|密码|令牌)["']?\s*[:=：]|(?:sk-|gh[pousr]_|github_pat_|AKIA|Bearer\s+)[\w.-]{6,}|-----BEGIN [\w ]*PRIVATE KEY-----|eyJ[\w-]+\.[\w-]+\.[\w-]+|[a-zA-Z0-9+/_=-]{40,}/i.test(text)
}
