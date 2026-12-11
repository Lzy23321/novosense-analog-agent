import { CORE_SCHEMA, dump, load } from './yaml.mjs'
import { HubError, requireValue } from './files.ts'

function mapping(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
export function parseFrontmatter(raw: string) {
  const match = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m.exec(raw)
  requireValue(match && match.index === 0 && match[1].length <= 65536, 'SKILL.md 缺少有效的 YAML 文件头或文件头太长')
  let data: unknown
  try { data = load(match[1], { schema: CORE_SCHEMA, maxDepth: 32 }) }
  catch { throw new HubError('SKILL.md 的 YAML 文件头格式有误') }
  requireValue(mapping(data) && (data.metadata === undefined || mapping(data.metadata)), '文件头及 metadata 必须是 YAML 映射')
  for (const flag of ['disable-model-invocation', 'user-invocable']) {
    const value = data[flag]
    if (value === undefined || typeof value === 'boolean') continue
    requireValue(typeof value === 'string' || typeof value === 'number', flag + ' 必须使用布尔值')
    const text = String(value).toLowerCase()
    requireValue(['1','0','on','off','true','false','yes','no'].includes(text), flag + ' 必须使用布尔值')
    data[flag] = ['1','on','true','yes'].includes(text)
  }
  return { data, metadata: data.metadata as Record<string, unknown> || {}, body: raw.slice(match[0].length) }
}
export function formatFrontmatter(data: Record<string, unknown>, body: string) {
  return '---\n' + dump(data, { schema: CORE_SCHEMA, lineWidth: -1 }) + '---\n' + body
}
export function rewrite(raw: string, name: string, metadata: Record<string, unknown>) {
  const parsed = parseFrontmatter(raw)
  return formatFrontmatter({ ...parsed.data, name, metadata: { ...parsed.metadata, ...metadata } }, parsed.body)
}
export const scalar = (v: unknown) => typeof v === 'string' || typeof v === 'number' ? String(v) : ''

