import { intact, type RequestData, type Suggestion, type Warning } from '../shared'

// Preserve case (mV vs MV), polarity, multiplicity, and the order of existing values.
// Ignore digits embedded in reference ids and identifiers such as M1.
const numbers = /(?<![a-zA-Z0-9_.])(?:[+\-−]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?)\s*(?:[fpnuµμmkKMGT]?(?:[vV](?:pp|rms|pk)?|[aAfFhHwWsSΩΩ]|[hH][zZ]|[oO]hms?|[mM]|[bB]ps)|d[Bb](?:m)?|deg|°[CF]?|℃|[cCK%]|meg|[fpnuµμmkMGT])?(?![a-zA-Z0-9_])/g
const corners = /(?<![a-zA-Z])(?:TT|FF|SS|FS|SF)(?![a-zA-Z])/gi
const sizes = /\b(?:[wW]\s*\/\s*[lL]\b|[wWlL](?=\s*(?:=|:|：|为|\d)))\s*(?:(?:=|:|：|为)?\s*[\d.]+[a-zA-Zµμ]*(?:\s*\/\s*[\d.]+[a-zA-Zµμ]*)?)?/g
const devices = /\b(?:[a-zA-Z]*mos[a-zA-Z0-9_]*|[a-zA-Z]*\d+[a-zA-Z_]*mos[a-zA-Z0-9_]*|(?:tsmc|smic|gf|sky|bcd|cmos|pdk)[-_a-z0-9]+)\b/gi
const constraints = /只读|仅分析|只分析|仅查看|先分析|保持[^，。；\n]{0,12}不变|(?:不需要|不需|不用|不必|无须|切勿|千万别|别再|不要|不许|不得|禁止|不可|不能|不允许|请勿|勿|别|不|无需|避免)\s*(?:直接|自动|实际|擅自|再|做任何|进行|先|随意|自行|任何)?\s*(?:修改|更改|改图|改动|改|写入|保存|覆盖|删除|运行|执行|启动|仿真|跑|动)|\bread[- ]only\b|\b(?:do not|don't|never|without|no)\s+\w+/gi
const actions = /修改|更改|改图|改动|写入|保存|覆盖|删除|运行|执行|启动|重写|替换|仿真|跑|改写|改为|改成|改原理图|改网表|改电路|写回|\b(?:edit|modify|write|save|overwrite|delete|run|execute|replace)\b/gi

function tokens(text: string, pattern: RegExp) {
  return (text.match(pattern) ?? []).map(s => s.replace(/\s/g, ''))
}
function changed(pattern: RegExp, before: string, after: string, context: string) {
  const original = tokens(before, pattern)
  const allowed = new Set(tokens(context, pattern))
  const existing = new Set(original)
  let i = 0
  for (const token of tokens(after, pattern)) {
    if (original[i] === token) i++
    else if (existing.has(token) || !allowed.has(token)) return true
  }
  return i !== original.length
}

export function validate(request: RequestData, output: Suggestion, context = '') {
  const { draft, refs } = request
  const text = output.enhanced_prompt
  const warnings: Warning[] = []
  if (!intact(text, refs)) warnings.push('references')
  if (output.changed !== (text !== draft)) warnings.push('inconsistent')
  if (text !== draft) {
    if (changed(numbers, draft, text, context)) warnings.push('values')
    if (changed(corners, draft, text, context)) warnings.push('corners')
    if (changed(sizes, draft, text, '')) warnings.push('dimensions')
    if (changed(devices, draft, text, '')) warnings.push('device')
    const retained = new Set(tokens(text, constraints))
    if (tokens(draft, constraints).some(rule => !retained.has(rule))) warnings.push('boundary')
    const previous = tokens(draft.replace(constraints, ''), actions)
    if (tokens(text.replace(constraints, ''), actions).some(action => !previous.includes(action))) warnings.push('actions')
    const normalize = (s: string) => s.toLowerCase().replace(/[\s?？。.,，:：]/g, '')
    const introduced = (s: string) => !!normalize(s) && normalize(text).includes(normalize(s)) && !normalize(draft).includes(normalize(s))
    if (output.missing_specs.some(({ field, question }) => introduced(field) || introduced(question))) warnings.push('missing')
  }
  return { ...output, missing_specs: output.missing_specs.slice(0, 3), validation: { ok: !warnings.length, warnings } }
}
