import { readFileSync, statSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

function requireValid(condition, message) {
  if (!condition) throw new Error(message)
}

const scale = { f: 1e-15, p: 1e-12, n: 1e-9, u: 1e-6, m: 1e-3, k: 1e3, meg: 1e6, g: 1e9 }

function numeric(value) {
  return String(value).split('*').reduce((product, factor) => {
    const token = factor.startsWith('(') && factor.endsWith(')') ? factor.slice(1, -1) : factor
    const match = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(meg|[fpnumkg])?$/i.exec(token)
    return match ? product * Number(match[1]) * (scale[match[2]?.toLowerCase()] ?? 1) : NaN
  }, 1)
}

function close(actual, expected, tolerance, label) {
  requireValid(Number.isFinite(expected) && Number.isFinite(actual) && Math.abs(actual - expected) <= Math.abs(expected) * tolerance,
    `${label}: expected ${expected}, got ${actual}`)
}

export function verifyNetlistDevices(text, expected, { tolerance = 1e-3, diffusionLength } = {}) {
  requireValid(expected?.length, 'No required devices')
  const lines = text.replace(/\/\/[^\n]*/g, '').replace(/\\[ \t]*\r?\n[ \t]*\+?|\r?\n[ \t]*\+/g, ' ')
  const instances = new Map()
  for (const line of lines.split('\n')) {
    const match = /^\s*(M[^\s(]*)\s*\([^)]*\)\s*(\S+)(.*)$/i.exec(line)
    if (!match) continue
    const [, name, model, assignments] = match
    requireValid(!instances.has(name), `Duplicate instance ${name}`)
    const params = Object.create(null)
    for (const [, key, value] of assignments.matchAll(/(?:^|\s)(\w+)\s*=\s*(\S+)/g)) {
      const field = key.toLowerCase()
      requireValid(!Object.hasOwn(params, field), `${name}: duplicate ${field}`)
      params[field] = numeric(value)
    }
    instances.set(name, { name, model, params })
  }
  const devices = expected.map(({ name, model, params: targets }) => {
    const device = instances.get(name)
    requireValid(device, `Missing instance ${name}`)
    requireValid(device.model === model, `${name}: expected model ${model}, got ${device.model}`)
    const { params } = device
    for (const [key, value] of Object.entries(targets)) close(params[key], numeric(value), tolerance, `${name}.${key}`)
    if (params.fw !== undefined && targets.fw === undefined && targets.w !== undefined) {
      close(params.fw, numeric(targets.w), tolerance, `${name}.fw`)
    }
    const width = params.fw ?? params.w
    requireValid(Number.isFinite(width) && width > 0, `${name}: invalid width`)
    for (const [area, perimeter] of [['as', 'ps'], ['ad', 'pd']]) {
      for (const key of [area, perimeter]) {
        requireValid(Number.isFinite(params[key]) && params[key] > 0, `${name}.${key}: missing or invalid CDF value`)
      }
      const length = diffusionLength === undefined ? params[area] / width : numeric(diffusionLength)
      if (diffusionLength !== undefined) close(params[area], width * length, tolerance, `${name}.${area}`)
      close(params[perimeter], 2 * (width + length), diffusionLength === undefined ? 0.1 : tolerance, `${name}.${perimeter}`)
    }
    return { ...device, width }
  })
  const ordered = devices.toSorted((left, right) => left.width - right.width)
  for (const [index, device] of ordered.entries()) {
    const previous = ordered[index - 1]
    if (!previous || previous.width === device.width) continue
    for (const key of ['as', 'ad', 'ps', 'pd']) {
      requireValid(device.params[key] > previous.params[key], `${device.name}.${key}: CDF did not scale with width`)
      if (key === 'as' || key === 'ad') {
        close(device.params[key] / previous.params[key], device.width / previous.width, 0.05, `${device.name}.${key} ratio`)
      }
    }
  }
  return devices
}

export function verifySpectreRunRecord(path) {
  const record = JSON.parse(readFileSync(path, 'utf8'))
  requireValid(record.status === 'ok' && record.exit_code === 0 && record.error_count === 0,
    `run.json: status=${record.status}, exit_code=${record.exit_code}, error_count=${record.error_count}: ${record.errors?.[0] ?? ''}`)
  const { raw_dir, log_path } = record.paths ?? record
  requireValid(raw_dir && statSync(resolve(dirname(path), raw_dir)).isDirectory(), 'Invalid raw_dir')
  const log = readFileSync(resolve(dirname(path), log_path ?? 'spectre.out'), 'utf8')
  requireValid(log.trim() && !/\b(?:fatal|failed to converge|did not converge|no convergence|convergence (?:failure|failed|error)|error \(SPECTRE-|[1-9]\d* errors?\b)/i.test(log),
    'Empty spectre.out or Spectre convergence error')
  return record
}

export function parsePsfAscii(text) {
  const vectors = Object.create(null)
  let section, sweep, samples = 0
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (!line) continue
    if (/^(HEADER|TYPE|SWEEP|TRACE|VALUE|END)$/.test(line)) {
      section = line
      if (section === 'END') break
      continue
    }
    if (section === 'SWEEP' && !sweep) sweep = /^"([^"]+)"/.exec(line)?.[1]
    if (section !== 'VALUE') continue
    const match = /^"((?:[^"\\]|\\.)+)"\s+(?:"[^"]+"\s+)?(\S+)$/.exec(line)
    requireValid(match, `Invalid PSF sample: ${line}`)
    const name = match[1].replaceAll('\\"', '"')
    const value = Number(match[2])
    requireValid(Number.isFinite(value), `Invalid PSF number: ${line}`)
    if (!sweep || name === sweep) samples = sweep ? samples + 1 : 1
    const vector = vectors[name] ??= []
    requireValid(vector.length === samples - 1, `Misaligned PSF vector: ${name}`)
    vector.push(value)
  }
  requireValid(section === 'END' && samples > 0 && Object.values(vectors).every(vector => vector.length === samples),
    'Incomplete PSF VALUE section')
  return { sweep, vectors }
}

function voltage(vectors, node) {
  const name = Object.keys(vectors).find(key => key.replace(/^v\("?([^"()]+)"?\)$/i, '$1').replace(/^\//, '').toLowerCase() === node)
  return vectors[name]
}

function crossings(axis, signal, threshold) {
  const edges = []
  for (let index = 1; index < axis.length; index++) {
    const before = signal[index - 1], after = signal[index]
    if ((before < threshold) === (after < threshold)) continue
    const fraction = (threshold - before) / (after - before)
    edges.push({ rising: after > before, at: axis[index - 1] + fraction * (axis[index] - axis[index - 1]) })
  }
  return edges
}

export function verifyInverterWaveforms({ tran, dc }, {
  vdd = 1.8, minVoh = 0.9 * vdd, maxVol = 0.1 * vdd, maxDelay = 1e-9,
} = {}) {
  requireValid(tran || dc, 'Missing inverter waveforms')
  const metrics = {}
  for (const [kind, waveform] of Object.entries({ tran, dc })) {
    if (!waveform) continue
    const { sweep, vectors } = waveform
    const axis = vectors[sweep]
    const input = voltage(vectors, 'in') ?? voltage(vectors, 'vin') ?? (kind === 'dc' && /^dc$/i.test(sweep) ? axis : undefined)
    const output = voltage(vectors, 'out') ?? voltage(vectors, 'vout')
    requireValid(axis?.length > 1 && (kind === 'tran') === (sweep.toLowerCase() === 'time') &&
      [input, output, axis].every(vector => vector?.length === axis.length && vector.every(Number.isFinite)),
    `${kind}: invalid sweep or missing input/output`)
    const voh = output.reduce((high, value) => Math.max(high, value))
    const vol = output.reduce((low, value) => Math.min(low, value))
    requireValid(voh >= minVoh && vol <= maxVol, `${kind}: insufficient swing, voh=${voh}, vol=${vol}`)
    if (metrics.swing === undefined) Object.assign(metrics, { voh, vol, swing: voh - vol })
    if (kind === 'dc') {
      const increasing = input.at(-1) > input[0]
      requireValid(input.every((value, index) => !index || (increasing ? value > input[index - 1] : value < input[index - 1])) &&
        output[increasing ? 0 : output.length - 1] >= minVoh && output[increasing ? output.length - 1 : 0] <= maxVol,
      'Invalid DC inverter polarity or sweep')
      const switches = crossings(input, output.map((value, index) => value - input[index]), 0)
      requireValid(switches.length === 1 && switches[0].at > 0 && switches[0].at < vdd, 'Invalid DC switching threshold')
      metrics.vm = switches[0].at
      continue
    }
    requireValid(axis.every((value, index) => !index || value > axis[index - 1]), 'Non-increasing time sweep')
    const triggers = crossings(axis, input, vdd / 2), responses = crossings(axis, output, vdd / 2)
    requireValid(triggers.length >= 2 && responses.length === triggers.length, 'Missing or extra inverter crossings')
    for (const [index, trigger] of triggers.entries()) {
      const response = responses[index]
      const delay = response.at - trigger.at
      const key = trigger.rising ? 'tpHL' : 'tpLH'
      requireValid(response.rising !== trigger.rising && delay > 0 && delay < maxDelay && response.at < (triggers[index + 1]?.at ?? Infinity),
        `Invalid ${key}: ${delay} s or wrong polarity`)
      metrics[key] = Math.max(metrics[key] ?? 0, delay)
    }
    requireValid(input.at(-1) < vdd / 2 ? output.at(-1) >= minVoh : output.at(-1) <= maxVol,
      'Transient output did not settle after the final input edge')
  }
  return metrics
}
