type SkillContext = 'code' | 'string' | 'line_comment' | 'block_comment'

const hints: Record<SkillContext, string> = {
  code: '请改用半角英文字符并移除 BOM、零宽字符和其他控制符。',
  string: '请使用 ASCII 字符串和路径，中文说明请放到 SKILL 源码之外。',
  line_comment: '请将行注释改为英文，或移到 SKILL 源码之外。',
  block_comment: '请将块注释改为英文，或移到 SKILL 源码之外。',
}

/** Check raw string fields before trimming/escaping or scan a complete SKILL program. */
export function checkedSkill(source: string, origin: string, kind: 'source' | 'string' = 'source'): string {
  // Scan the prefix for diagnostic context only when a violation is found.
  const bad = source.search(/[^\x20-\x7e\t\r\n]/)
  if (bad < 0) return source
  let context: SkillContext = kind === 'string' ? 'string' : 'code'
  let escaped = false
  let line = 1
  let lineStart = 0
  for (let i = 0; i < bad; i++) {
    const ch = source[i]
    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && source[i + 1] === '\n') i++
      line++
      lineStart = i + 1
      if (context === 'line_comment') context = 'code'
      escaped = false
      continue
    }
    // Raw fields will be quoted later. Their quotes and comment markers are data.
    if (kind === 'string' || context === 'line_comment') continue
    if (context === 'block_comment') {
      if (ch === '*' && source[i + 1] === '/') {
        context = 'code'
        i++
      }
    } else if (escaped) {
      escaped = false
    } else if (ch === '\\') {
      escaped = true
    } else if (ch === '"') {
      context = context === 'string' ? 'code' : 'string'
    } else if (context === 'code') {
      if (ch === ';') context = 'line_comment'
      else if (ch === '/' && source[i + 1] === '*') {
        context = 'block_comment'
        i++
      }
    }
  }
  const code = 'SKILL_INVALID_CHAR'
  const codepoint = 'U+' + source.codePointAt(bad)!.toString(16).toUpperCase().padStart(4, '0')
  const column = bad - lineStart + 1
  const message = `${code}: ${codepoint} at line ${line}, column ${column} (${context}). ` +
    `Use printable ASCII, TAB, CR or LF only. ${hints[context]} [${origin}]`
  throw Object.assign(new Error(message), { code, codepoint, line, column, context })
}
