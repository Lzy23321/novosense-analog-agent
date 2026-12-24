import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'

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

export function verifyNetlistDevices(text, expected, { tolerance = 1e-3, diffusionLength, checkWidthScaling = true } = {}) {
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
  const devices = expected.map(({ name, model, params: targets = {} }) => {
    const device = instances.get(name)
    requireValid(device, `Missing instance ${name}`)
    if (model) requireValid(device.model === model, `${name}: expected model ${model}, got ${device.model}`)
    const { params } = device
    for (const [key, value] of Object.entries(targets)) close(params[key], numeric(value), tolerance, `${name}.${key}`)
    if (params.fw !== undefined && targets.fw === undefined && targets.w !== undefined && (params.nf === undefined || params.nf === 1)) {
      close(params.fw, numeric(targets.w), tolerance, `${name}.fw`)
    }
    const fingerWidth = params.fw ?? (params.w !== undefined && params.nf > 1 ? params.w / params.nf : params.w)
    const width = params.w ?? (params.fw !== undefined && params.nf > 1 ? params.fw * params.nf : params.fw)
    requireValid(Number.isFinite(width) && width > 0 && Number.isFinite(fingerWidth) && fingerWidth > 0, `${name}: invalid width`)
    for (const [area, perimeter] of [['as', 'ps'], ['ad', 'pd']]) {
      for (const key of [area, perimeter]) {
        requireValid(Number.isFinite(params[key]) && params[key] > 0, `${name}.${key}: missing or invalid CDF value`)
      }
      if (params.nf === undefined || params.nf === 1) {
        const length = diffusionLength === undefined ? params[area] / width : numeric(diffusionLength)
        if (diffusionLength !== undefined) close(params[area], width * length, tolerance, `${name}.${area}`)
        close(params[perimeter], 2 * (width + length), diffusionLength === undefined ? 0.15 : tolerance, `${name}.${perimeter}`)
      }
    }
    return { ...device, width, fingerWidth }
  })
  if (checkWidthScaling) {
    const singleFinger = devices.filter(device => device.params.nf === undefined || device.params.nf === 1)
    const ordered = singleFinger.toSorted((left, right) => left.width - right.width)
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

// Full reads are for small verification fixtures. Each VALUE entry, including the sweep
// axis or a complex tuple, occupies one vector cell.
export const PSF_ASCII_LIMITS = Object.freeze({ bytes: 8 * 1024 * 1024, points: 100_000, cells: 300_000 })

function checkPsfBudget(kind, count) {
  const limit = PSF_ASCII_LIMITS[kind]
  if (count > limit) throw new Error(`PSF ASCII ${kind} limit exceeded: ${count} > ${limit}`)
}

export function readPsfAscii(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
  try {
    const stat = fstatSync(fd)
    requireValid(stat.isFile(), 'PSF ASCII requires a regular file')
    checkPsfBudget('bytes', stat.size)
    // Probe one extra byte on this descriptor so growth never turns into an unbounded read.
    const buffer = Buffer.allocUnsafe(stat.size + 1)
    let length = 0
    while (length < buffer.length) {
      const bytes = readSync(fd, buffer, length, buffer.length - length)
      if (!bytes) break
      length += bytes
    }
    checkPsfBudget('bytes', length)
    requireValid(length === stat.size, 'PSF ASCII size changed during read')
    return parsePsfAscii(buffer.toString('utf8', 0, length))
  } catch (error) {
    throw new Error(`${path}: ${error.message}`, { cause: error })
  } finally {
    closeSync(fd)
  }
}

export function parsePsfAscii(text) {
  checkPsfBudget('bytes', Buffer.byteLength(text))
  const vectors = Object.create(null)
  let section, sweep, samples = 0, cells = 0
  for (const [raw] of text.matchAll(/[^\n]+/g)) {
    const line = raw.trim()
    if (!line) continue
    if (/^(HEADER|TYPE|SWEEP|TRACE|VALUE|END)$/.test(line)) {
      section = line
      if (section === 'END') break
      continue
    }
    if (section === 'SWEEP' && !sweep) sweep = /^"([^"]+)"/.exec(line)?.[1]
    if (section !== 'VALUE') continue
    checkPsfBudget('cells', ++cells)
    const match = /^"((?:[^"\\]|\\.)+)"\s+(?:"[^"]+"\s+)?(?:\(\s*([^\s()]+)\s+([^\s()]+)\s*\)|(\S+))$/.exec(line)
    requireValid(match, `Invalid PSF sample: ${line}`)
    const name = match[1].replaceAll('\\"', '"')
    if (!sweep || name === sweep) {
      samples = sweep ? samples + 1 : 1
      checkPsfBudget('points', samples)
    }
    let value
    if (match[2] !== undefined && match[3] !== undefined) {
      const re = Number(match[2])
      const im = Number(match[3])
      requireValid(Number.isFinite(re) && Number.isFinite(im), `Invalid PSF complex number: ${line}`)
      value = { re, im, mag: Math.hypot(re, im), phaseDeg: Math.atan2(im, re) * (180 / Math.PI) }
    } else {
      value = Number(match[4])
      requireValid(Number.isFinite(value), `Invalid PSF number: ${line}`)
    }
    const vector = vectors[name] ??= []
    requireValid(vector.length === samples - 1, `Misaligned PSF vector: ${name}`)
    vector.push(value)
  }
  requireValid(section === 'END' && samples > 0 && Object.values(vectors).every(vector => vector.length === samples),
    'Incomplete PSF VALUE section')
  return { sweep, vectors }
}

function voltage(vectors, node) {
  const target = node.toLowerCase()
  const name = Object.keys(vectors).find(key => key.replace(/^v\("?([^"()]+)"?\)$/i, '$1').replace(/^\//, '').toLowerCase() === target)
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

function magnitude(sample) {
  if (typeof sample === 'number') return Math.abs(sample)
  if (sample && typeof sample === 'object' && Number.isFinite(sample.mag)) return sample.mag
  return NaN
}

function phaseDeg(sample) {
  if (sample && typeof sample === 'object' && Number.isFinite(sample.phaseDeg)) return sample.phaseDeg
  return NaN
}

function unwrapPhases(phases) {
  const unwrapped = []
  let offset = 0
  for (let i = 0; i < phases.length; i++) {
    let val = phases[i] + offset
    if (i > 0) {
      while (val - unwrapped[i - 1] > 180) {
        offset -= 360
        val -= 360
      }
      while (val - unwrapped[i - 1] < -180) {
        offset += 360
        val += 360
      }
    }
    unwrapped.push(val)
  }
  return unwrapped
}

export function verifyRcAcWaveform(ac, { node = 'out', expectedFcHz, tolerance = 0.08 } = {}) {
  requireValid(ac && /^freq$/i.test(ac.sweep ?? ''), 'Missing or invalid AC frequency sweep')
  const freq = ac.vectors[ac.sweep]
  const out = voltage(ac.vectors, node)
  requireValid(freq?.length > 2 && out?.length === freq.length, `AC: missing node ${node}`)
  requireValid(freq.every((value, index) => !index || value > freq[index - 1]), 'AC: non-increasing frequency sweep')
  const mags = out.map(magnitude)
  requireValid(mags.every(value => Number.isFinite(value) && value > 0), 'AC: invalid complex magnitudes')
  const db = mags.map(value => 20 * Math.log10(value))
  const dcGainDb = db[0]
  const targetDb = dcGainDb - 3.0103
  let fcHz = NaN
  for (let i = 1; i < freq.length; i++) {
    if (db[i - 1] >= targetDb && db[i] <= targetDb) {
      const frac = (targetDb - db[i - 1]) / (db[i] - db[i - 1])
      const logF = Math.log10(freq[i - 1]) + frac * (Math.log10(freq[i]) - Math.log10(freq[i - 1]))
      fcHz = 10 ** logF
      break
    }
  }
  requireValid(Number.isFinite(fcHz) && fcHz > 0, 'AC: failed to find -3 dB cutoff frequency')
  if (expectedFcHz !== undefined) close(fcHz, expectedFcHz, tolerance, 'AC fcHz')
  return { dcGainDb, fcHz, minDb: Math.min(...db), maxDb: Math.max(...db) }
}

export function verifyOpampAcDc({ ac, dcOp }, {
  outNode = 'out', vddSource = 'VDD:p', vdd = 1.8, loadCapF = 2e-12,
  minGainDb, minUgbHz, minPmDeg, maxPowerW,
} = {}) {
  requireValid(ac && /^freq$/i.test(ac.sweep ?? ''), 'Missing AC waveform for op-amp verification')
  const freq = ac.vectors[ac.sweep]
  const out = voltage(ac.vectors, outNode)
  requireValid(freq?.length > 2 && out?.length === freq.length, `OpAmp AC: missing output node ${outNode}`)
  const mags = out.map(magnitude)
  const db = mags.map(value => 20 * Math.log10(Math.max(value, 1e-30)))
  const rawPhases = out.map(phaseDeg)
  const phases = unwrapPhases(rawPhases)
  const dcGainDb = db[0]
  let ugbHz = NaN
  let pmDeg = NaN
  for (let i = 1; i < freq.length; i++) {
    if (db[i - 1] >= 0 && db[i] <= 0) {
      const frac = (0 - db[i - 1]) / (db[i] - db[i - 1])
      const logF = Math.log10(freq[i - 1]) + frac * (Math.log10(freq[i]) - Math.log10(freq[i - 1]))
      ugbHz = 10 ** logF
      const phaseAtUgb = phases[i - 1] + frac * (phases[i] - phases[i - 1])
      const normalized = ((phaseAtUgb % 360) + 360) % 360
      pmDeg = normalized > 180 ? normalized - 180 : 180 - normalized
      break
    }
  }
  let iddA = NaN
  let powerW = NaN
  if (dcOp?.vectors) {
    const key = Object.keys(dcOp.vectors).find(k => k.toLowerCase() === vddSource.toLowerCase() || k.toLowerCase() === `i("${vddSource.toLowerCase()}")`)
    if (key && Number.isFinite(dcOp.vectors[key]?.[0])) {
      iddA = Math.abs(dcOp.vectors[key][0])
      powerW = iddA * vdd
    }
  }
  const gates = []
  if (minGainDb !== undefined) gates.push({ name: 'dcGainDb', actual: dcGainDb, limit: `>= ${minGainDb}`, passed: Number.isFinite(dcGainDb) && dcGainDb >= minGainDb })
  if (minUgbHz !== undefined) gates.push({ name: 'ugbHz', actual: ugbHz, limit: `>= ${minUgbHz}`, passed: Number.isFinite(ugbHz) && ugbHz >= minUgbHz })
  if (minPmDeg !== undefined) gates.push({ name: 'pmDeg', actual: pmDeg, limit: `>= ${minPmDeg}`, passed: Number.isFinite(pmDeg) && pmDeg >= minPmDeg })
  if (maxPowerW !== undefined) gates.push({ name: 'powerW', actual: powerW, limit: `<= ${maxPowerW}`, passed: Number.isFinite(powerW) && powerW <= maxPowerW })
  const passedCount = gates.filter(g => g.passed).length
  const totalCount = gates.length
  const fomSmallSignal = Number.isFinite(ugbHz) && Number.isFinite(iddA) && iddA > 0
    ? ((ugbHz / 1e6) * (loadCapF / 1e-12)) / (iddA / 1e-3)
    : null
  return {
    metrics: { dcGainDb, ugbHz, pmDeg, iddA, powerW, fomSmallSignal },
    gates,
    passedCount,
    totalCount,
    passRatio: totalCount ? passedCount / totalCount : 1,
    fullSpecPass: gates.every(g => g.passed),
  }
}

export function verifyPvtCorners(cornerResults, requiredCorners = ['tt', 'ss', 'ff']) {
  const byCorner = new Map(cornerResults.map(item => [String(item.corner).toLowerCase(), item]))
  const missing = requiredCorners.filter(c => !byCorner.has(c.toLowerCase()))
  const evaluated = requiredCorners.filter(c => byCorner.has(c.toLowerCase())).map(c => byCorner.get(c.toLowerCase()))
  const failed = evaluated.filter(item => !item.fullSpecPass)
  return {
    requiredCorners,
    missing,
    evaluatedCount: evaluated.length,
    passedCount: evaluated.length - failed.length,
    failedCorners: failed.map(item => item.corner),
    fullPvtPass: missing.length === 0 && failed.length === 0,
  }
}

export function snapshotDirectoryTree(rootDir, { ignore = new Set(['.git']) } = {}) {
  const files = Object.create(null)
  function walk(current) {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (ignore.has(entry.name)) continue
      const full = join(current, entry.name)
      const rel = relative(rootDir, full).replaceAll('\\', '/')
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) {
        const hash = createHash('sha256').update(readFileSync(full)).digest('hex')
        files[rel] = { size: statSync(full).size, sha256: hash }
      }
    }
  }
  walk(rootDir)
  return files
}

export function diffDirectorySnapshots(before, after) {
  const added = []
  const removed = []
  const modified = []
  for (const [file, meta] of Object.entries(after)) {
    if (!Object.hasOwn(before, file)) added.push(file)
    else if (before[file].sha256 !== meta.sha256) modified.push(file)
  }
  for (const file of Object.keys(before)) {
    if (!Object.hasOwn(after, file)) removed.push(file)
  }
  added.sort()
  removed.sort()
  modified.sort()
  return { added, removed, modified, unchanged: added.length === 0 && removed.length === 0 && modified.length === 0 }
}
