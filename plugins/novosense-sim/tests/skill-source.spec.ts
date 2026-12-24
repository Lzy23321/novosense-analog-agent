import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { checkedSkill } from '../src/skill-source.ts'

describe('SKILL source character policy', () => {
  it('preserves all printable ASCII plus TAB, CR and LF, rejects every other ASCII control', () => {
    const allowed = '\t\r\n' + Array.from({ length: 95 }, (_, i) => String.fromCharCode(i + 32)).join('')
    expect(checkedSkill(allowed, 'test')).toBe(allowed)
    for (let i = 0; i <= 127; i++) {
      const ch = String.fromCharCode(i)
      if (!allowed.includes(ch)) expect(() => checkedSkill(ch, 'test')).toThrow(/SKILL_INVALID_CHAR/)
    }
  })

  it.each([
    ['\uFEFFfoo()', 'FEFF', 1, 1, 'code'],
    [';\t"/*中', '4E2D', 1, 6, 'line_comment'],
    [';ignore\r\n\t\r\nx\r;abc\n 😀', '1F600', 5, 2, 'code'],
    ['/* ;"\r\n\t\u200B', '200B', 2, 2, 'block_comment'],
    ['/* closed */\u007f', '007F', 1, 13, 'code'],
    ['"a\\";/*\u00A0', '00A0', 1, 8, 'string'],
    ['"a\\\\";Ω', '03A9', 1, 7, 'line_comment'],
    ['"\\\u0000', '0000', 1, 3, 'string'],
    ['\\;，', 'FF0C', 1, 3, 'code'],
    ['"/*";\r\n/*\n*/"é', '00E9', 3, 4, 'string'],
  ] as const)('reports the first violation in %j', (source, point, line, column, context) => {
    const check = () => checkedSkill(source + 'do_not_echo中', 'test')
    expect(check).toThrow(expect.objectContaining({
      code: 'SKILL_INVALID_CHAR',
      codepoint: 'U+' + point, line, column, context,
      message: expect.stringContaining(`SKILL_INVALID_CHAR: U+${point} at line ${line}, column ${column} (${context}).`),
    }))
    expect(check).toThrow(/ASCII.*请/)
    expect(check).not.toThrow(/do_not_echo/)
  })

  it('agrees with the Bridge policy on ASCII controls, escape sequences, CRLF and Unicode', () => {
    const policy = fileURLToPath(new URL('../../../patches/virtuoso-bridge/skill_ascii.py', import.meta.url))
    const samples = ['\r\n', '"\\";', ';/*"', '/*;\r\n', '/* */\\;', '/* */"\\\\";'].flatMap(prefix =>
      [...Array.from({ length: 128 }, (_, n) => String.fromCharCode(n)), '中', '😀', '，', '\uFEFF', '\u200b']
        .map(ch => prefix + ch))
    const python = 'import json,runpy,sys; check=runpy.run_path(sys.argv[1])["skill_ascii_issue"]; print(json.dumps([check(s) for s in json.load(sys.stdin)]))'
    const expected = JSON.parse(execFileSync('python3.11', ['-I', '-B', '-c', python, policy], {
      encoding: 'utf8', input: JSON.stringify(samples), timeout: 5000,
    }))
    expect(samples.map(sample => {
      try { checkedSkill(sample, 'test'); return null }
      catch (err) { return { ...err as object } }
    })).toEqual(expected)
  })

  it.each(['novosense_cdf_engine.il', 'pdk-netlist.il'])('checks the bundled %s including comments', file => {
    const source = readFileSync(new URL('../templates/' + file, import.meta.url), 'utf8')
    expect(checkedSkill(source, file)).toBe(source)
  })
})
