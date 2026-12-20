import { describe, expect, it } from 'vitest'
import { parseSuggestion, systemPrompt } from '../src/host/prompt'
import { validate } from '../src/host/validator'
import { protect, validRequest, type Suggestion } from '../src/shared'

const suggestion = (text: string, changed = true): Suggestion => ({
  intent: '分析', enhanced_prompt: text, missing_specs: [], changed,
})
const check = (text: string, after: string, context = '') => validate({
  sessionId: 'S', style: 'concise', ...protect(text),
}, suggestion(after), context).validation

describe('structured model output', () => {
  it('requires strict JSON and separates styles', () => {
    expect(systemPrompt('concise')).toContain('精简')
    expect(systemPrompt('engineering')).toContain('工程化')
    const s = suggestion('保持原稿', false)
    expect(parseSuggestion(JSON.stringify(s))).toEqual(s)
    expect(() => parseSuggestion('~~~json\n' + JSON.stringify(s))).toThrow()
  })
  it.each([null, {}, { ...suggestion(''), changed: 1 }, { ...suggestion('a'), missing_specs: ['b'] },
    { ...suggestion('a'), changed: 'false' }, { ...suggestion(' '), changed: false }])('rejects invalid shape %j', data => {
    expect(() => parseSuggestion(JSON.stringify(data))).toThrow()
  })
  it('passes unchanged text without reinterpretation but catches false declarations', () => {
    const input = { sessionId: '1', draft: '只读 TT 1.8V', refs: [], style: 'concise' as const }
    expect(validate(input, suggestion(input.draft, false)).validation.ok).toBe(true)
    expect(validate(input, suggestion('其他文本', false)).validation.warnings).toContain('inconsistent')
  })
  it('limits questions to three and checks leakage from all candidates', () => {
    const input = { sessionId: '1', draft: '看看这个电路', refs: [], style: 'concise' as const }
    const missing_specs = ['负载', '温度', '电源', '相位裕度'].map(field => ({ field, question: field + '是多少？' }))
    const output = { ...suggestion('请检查这个电路'), missing_specs }
    expect(validate(input, output).missing_specs).toHaveLength(3)
    expect(validate(input, output).validation.ok).toBe(true)
    expect(validate(input, { ...output, enhanced_prompt: '相位裕度是多少？' }).validation.warnings).toContain('missing')
  })
})
describe('engineering invariants', () => {
  const text = '只读，检查 TT 1.8V 60deg 100MHz 27C W/L=1u/0.18u'
  it('allows whitespace around units', () => {
    expect(check(text, '请' + text.replace('1.8V', '1.8 V')).ok).toBe(true)
  })
  it.each(['1.8V', '60deg', '100MHz', '27C', '1u', '0.18u'])('detects missing %s', v => {
    expect(check(text, text.replace(v, '')).ok).toBe(false)
  })
  it.each(['3.3V', '2.5 pF', '-40℃', '1e-6A', '10kΩ', '5mVpp', '3Vrms', '55nm', '2mV', '37°C', '40dB', '1u', '36%'])('detects invented %s', v => {
    expect(check('分析电路', '以' + v + '分析电路').warnings).toContain('values')
  })
  it.each(['TT', 'FF', 'SS', 'FS', 'SF'])('preserves %s', corner => {
    expect(check('分析', '分析' + corner).warnings).toContain('corners')
    expect(check(corner + ' 仿真', '仿真').warnings).toContain('corners')
  })
  it('allows grounded context without overriding the original', () => {
    expect(check('分析它', '分析它在 TT 1.8V 下的性能', 'TT 1.8V').ok).toBe(true)
    expect(check('分析 SS 1.2V', '分析 TT 1.8V', 'TT 1.8V').ok).toBe(false)
  })
  it('guards device dimensions, polarity, unit case and PDK names', () => {
    expect(check('检查 W/L', '检查尺寸').warnings).toContain('dimensions')
    expect(check('W=1u L=2u', 'L=1u W=2u').warnings).toContain('dimensions')
    expect(check('检查 -40C', '检查 40C').ok).toBe(false)
    expect(check('检查 1mV', '检查 1MV').ok).toBe(false)
    expect(check('分析', '分析 TSMC28').warnings).toContain('device')
  })
  it.each(['不要修改', '只读', '先分析不改图', '不要运行', '禁止覆盖', 'do not run', 'read-only'])('guards %s', rule => {
    expect(check(rule + '，检查', '检查电路').warnings).toContain('boundary')
  })
  it('disallows new actions even when a prohibition is retained', () => {
    expect(check('不要修改', '不要修改，但请覆盖文件').warnings).toContain('actions')
    expect(check('不要运行', '不要运行，然后运行').warnings).toContain('actions')
  })
  const refs = '请查看@clv[L/X/schematic]和@clv[L/Y/schematic]'
  it('protects repeated references by occurrence', () => {
    expect(check(refs, '分析[[REF_0]]与[[REF_1]]').ok).toBe(true)
    expect(validRequest({ sessionId: 's', style: 'concise', ...protect(refs) })).toBe(true)
  })
  it.each(['', '[[REF_1]][[REF_0]]', '[[REF_0]]', '[[REF_0]][[REF_0]]', '[[REF_0]][[REF_1]][[REF_9]]',
    '[[REF_0]][[REF_1]]@clv[L/X]', '[[REF_00]][[REF_1]]'])('blocks missing, reordered or forged markers %s', output => {
    expect(check(refs, '检查' + output).warnings).toContain('references')
  })
})

it('validator: handles punctuation around values, ignores identifiers like M1, and catches Chinese negation prefixes', () => {
  const r1 = validate(
    { draft: '检查 M1 电流与电压:1.8V', refs: [], sessionId: 's1', style: 'concise' },
    { intent: 'analysis', enhanced_prompt: '请检查 M1 电流以及电压 1.8V', missing_specs: [], changed: true },
  )
  expect(r1.validation.ok).toBe(true)
  expect(r1.validation.warnings).toEqual([])

  const r2 = validate(
    { draft: '不需要修改原理图，仅查看节点电压', refs: [], sessionId: 's1', style: 'concise' },
    { intent: 'analysis', enhanced_prompt: '修改原理图并查看节点电压', missing_specs: [], changed: true },
  )
  expect(r2.validation.ok).toBe(false)
  expect(r2.validation.warnings).toContain('boundary')
})
