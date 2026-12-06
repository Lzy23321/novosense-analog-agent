import { describe, expect, it } from 'vitest'
import { formatClvLabel, formatClvMention, nextClvMention, parseClvMention } from '../src/shared/clv-mention.ts'

describe('CLV mentions', () => {
  it.each([
    [{ library: '测试库' }, '@clv[测试库]'],
    [{ library: 'IC Design', cell: 'OTA' }, '@clv[IC Design/OTA]'],
    [{ library: 'test_prj', cell: 'FullAdder', view: 'schematic' }, '@clv[test_prj/FullAdder/schematic]'],
  ] as const)('round trips %j', (ref, text) => {
    expect(formatClvMention(ref)).toBe(text)
    expect(formatClvLabel(ref)).toBe(text.slice(5, -1))
    expect(parseClvMention(text)).toEqual(ref)
  })

  it('finds complete tokens at the requested offset, including after malformed input', () => {
    const raw = '@clv[bad//view] and @clv[bad @clv[lib/cell] @clv[next]'
    const first = nextClvMention(raw, 0)!
    expect(first.raw).toBe('@clv[lib/cell]')
    expect(raw.slice(first.start, first.end)).toBe(first.raw)
    expect(nextClvMention(raw, first.end)?.ref).toEqual({ library: 'next' })
    expect(nextClvMention(raw, raw.length)).toBeUndefined()
  })

  it('rejects ambiguous segments and incomplete references', () => {
    for (const raw of ['@clv[]', '@clv[a/b/c/d]', '@clv[a//c]', '@clv[a/b\nc]', '@clv[ a ]', 'clv[a]', '@clv[a']) {
      expect(parseClvMention(raw)).toBeUndefined()
    }
    expect(() => formatClvMention({ library: 'a', view: 'b' })).toThrow()
    expect(() => formatClvMention({ library: 'a/b' })).toThrow()
  })
})
