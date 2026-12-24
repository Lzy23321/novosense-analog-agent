import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs, { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import {
  diffDirectorySnapshots, parsePsfAscii, PSF_ASCII_LIMITS, readPsfAscii, snapshotDirectoryTree,
  verifyInverterWaveforms, verifyNetlistDevices, verifyOpampAcDc, verifyPvtCorners, verifyRcAcWaveform, verifySpectreRunRecord,
} from '../lib/eda-verifier.mjs'
import { checkSchematic, stageVirtuosoProject } from '../verify-eda.mjs'

const netlist = `MN0 (out in 0 0) n18 w=(2u) l=180n as=960f ad=960f ps=4.96u pd=4.96u \\
    m=(1)*(1)
MP0 (out in vdd vdd) p18 w=4u fw=4u l=0.18u
+ as=1.92p ad=1.92p ps=8.96u pd=8.96u m=1`
const expected = [
  { name: 'MN0', model: 'n18', params: { w: '2u', l: '180n', m: 1 } },
  { name: 'MP0', model: 'p18', params: { w: 4e-6, fw: '4u', l: '180n', m: 1 } },
]

test('L0 validates real SI expressions, both continuations and CDF geometry', () => {
  const [nmos, pmos] = verifyNetlistDevices(netlist, expected, { diffusionLength: '480n' })
  assert.equal(nmos.params.m, 1)
  assert.equal(pmos.params.fw, 4e-6)
  assert.ok(Math.abs(pmos.params.as / nmos.params.as - 2) < 1e-10)
  assert.equal(verifyNetlistDevices(netlist.replace('4u fw', '4.001u fw'), expected).length, 2)
  assert.throws(() => verifyNetlistDevices(netlist.replace('MN0', 'M0'), expected), /Missing instance MN0/)
  assert.throws(() => verifyNetlistDevices(netlist.replace('p18', 'n18'), expected), /model p18/)
  assert.throws(() => verifyNetlistDevices(netlist.replace('2u)', '1u)'), expected), /MN0.w/)
  assert.throws(() => verifyNetlistDevices(netlist.replace('fw=4u', 'fw=2u'), expected), /MP0.fw/)
  assert.throws(() => verifyNetlistDevices(netlist.replace('m=1', 'm=2'), expected), /MP0.m/)
})

test('L0 rejects missing, invalid and stuck-default junction geometry even when w changed', () => {
  for (const replacement of ['', 'as=0', 'as=-1p', 'as=unknown']) {
    assert.throws(() => verifyNetlistDevices(netlist.replace('as=960f', replacement), expected), /MN0.as/)
  }
  const stuck = netlist.replaceAll('1.92p', '960f').replaceAll('8.96u', '4.96u')
  assert.throws(() => verifyNetlistDevices(stuck, expected), /MP0/)
  assert.throws(() => verifyNetlistDevices(stuck.replace('fw=4u', 'fw=2u'), [
    { name: 'MP0', model: 'p18', params: { w: '4u' } },
  ]), /MP0.fw/)
  assert.throws(() => verifyNetlistDevices(netlist.replace('pd=8.96u', 'pd=4.96u'), expected), /MP0.pd/)
  assert.throws(() => verifyNetlistDevices(netlist.replace('ad=1.92p', 'ad=1.60p'), expected), /ad ratio/)
  assert.throws(() => verifyNetlistDevices(netlist.replace('as=960f', 'as=480f'), expected.slice(0, 1),
    { diffusionLength: '480n' }), /MN0.as/)
})

function temporary(context) {
  const dir = mkdtempSync(join(tmpdir(), 'verify-eda-test-'))
  context.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('--with-virtuoso stages only the selected PDK, dfII and a new private scratch library', context => {
  const project = temporary(context)
  const workspace = temporary(context)
  const cdsLib = join(project, 'cds.lib')
  const library = join(project, 'pdk')
  const include = 'SOFTINCLUDE /tools/share/cdssetup/dfII/cds.lib'
  const original = `${include}\nDEFINE smic18mmrf pdk\nDEFINE ns_verify_scratch user_data\nDEFINE other other\n`
  writeFileSync(cdsLib, original)
  const staged = stageVirtuosoProject({ lib: 'smic18mmrf', library, cdsLib }, workspace)
  assert.equal(readFileSync(staged, 'utf8'), `${include}\nDEFINE smic18mmrf "${library}"\nDEFINE ns_verify_scratch ${workspace}/ns_verify_scratch\n`)
  assert.equal(statSync(staged).mode & 0o777, 0o400)
  assert.equal(statSync(join(workspace, 'ns_verify_scratch')).mode & 0o777, 0o700)
  assert.equal(readFileSync(cdsLib, 'utf8'), original)
  assert.deepEqual(readdirSync(project), ['cds.lib'])
  assert.throws(() => stageVirtuosoProject({ lib: 'bad\nDEFINE', library, cdsLib }, workspace), /Invalid PDK/)
})

test('--with-virtuoso requires saved zero-error zero-warning schCheck and full CDF readback', () => {
  const devices = {
    MN0: { model: 'n18', w: '2u', fw: '2u', l: '180n', as: '960f', ad: '960f', ps: '4.96u', pd: '4.96u',
      terms: { D: 'OUT', G: 'IN', S: 'VSS', B: 'VSS' } },
    MP0: { model: 'p18', w: '4u', fw: '4u', l: '180n', as: '1.92p', ad: '1.92p', ps: '8.96u', pd: '8.96u',
      terms: { D: 'OUT', G: 'IN', S: 'VDD', B: 'VDD' } },
  }
  const result = { saved: true, errors: 0, warnings: 0, devices }
  assert.deepEqual(checkSchematic(result), result)
  for (const invalid of [{ saved: false }, { errors: 1 }, { warnings: 1 }]) {
    assert.throws(() => checkSchematic({ ...result, ...invalid }), /schCheck/)
  }
  for (const field of ['fw', 'w', 'as', 'ad', 'ps', 'pd']) {
    const MP0 = { ...devices.MP0, [field]: devices.MN0[field] }
    assert.throws(() => checkSchematic({ ...result, devices: { ...devices, MP0 } }), new RegExp(`MP0.${field}`))
  }
  assert.throws(() => checkSchematic({ ...result, devices: { MN0: devices.MN0 } }), /Missing instance MP0/)
  const wrong = { ...devices.MP0, terms: devices.MN0.terms }
  assert.throws(() => checkSchematic({ ...result, devices: { ...devices, MP0: wrong } }), /connectivity/)
})

test('L1 requires a closed successful run, raw directory and clean nonempty log', context => {
  const dir = temporary(context)
  const path = join(dir, 'run.json')
  const paths = { raw_dir: join(dir, 'spectre.raw'), log_path: join(dir, 'spectre.out') }
  const record = { status: 'ok', error_count: 0, exit_code: 0, paths }
  const check = fields => {
    writeFileSync(path, JSON.stringify({ ...record, ...fields }))
    return verifySpectreRunRecord(path)
  }
  assert.throws(() => check(), /spectre.raw/)
  mkdirSync(paths.raw_dir)
  for (const log of [' ', 'FATAL (SPECTRE-1)', 'DC failed to converge', 'spectre completes with 2 errors']) {
    writeFileSync(paths.log_path, log)
    assert.throws(() => check(), /spectre.out/)
  }
  writeFileSync(paths.log_path, 'spectre completes with 0 errors, 4 warnings, and 9 notices.')
  assert.deepEqual(check(), record)
  for (const fields of [{ status: 'running' }, { status: 'unverified' }, { exit_code: null }, { exit_code: 1 }, { error_count: 1 }]) {
    assert.throws(() => check(fields), /run.json/)
  }
})

function psf(sweep, rows) {
  return `HEADER
"PSFversion" "1.00"
TYPE
"sweep" FLOAT DOUBLE PROP(
"key" "sweep"
)
SWEEP
"${sweep}" "sweep" PROP(
"sweep_direction" 0
)
TRACE
"in" "V"
"out" "V"
VALUE
${rows.map(([axis, input, output]) => `"${sweep}" ${axis}\n"in" ${input}\n"out" ${output}`).join('\n')}
END\n`
}

const inputs = [0, 0, 1.8, 1.8, 1.8, 0, 0, 0]
const outputs = [1.8, 1.8, 1.8, 0, 0, 0, 1.8, 1.8]
const transient = values => psf('time', inputs.map((input, index) => [index * 1e-10, input, values[index]]))
const dcText = psf('dc', [[0, 0, 1.8], [0.6, 0.6, 1.5], [1.2, 1.2, 0.3], [1.8, 1.8, 0]])

test('PSF ASCII enforces byte bounds before reading and rejects non-regular files', context => {
  const dir = temporary(context)
  const file = join(dir, 'sweep.dc')
  assert.throws(() => readPsfAscii(dir), /regular file/)
  writeFileSync(file, dcText.padEnd(PSF_ASCII_LIMITS.bytes))
  assert.deepEqual(readPsfAscii(file), parsePsfAscii(dcText))
  fs.truncateSync(file, PSF_ASCII_LIMITS.bytes + 1)
  const rejectRead = () => assert.fail('Oversized file reached a read call')
  context.mock.method(fs, 'readSync', rejectRead)
  context.mock.method(fs, 'readFileSync', rejectRead)
  syncBuiltinESMExports()
  try {
    assert.throws(() => readPsfAscii(file), /sweep\.dc: PSF ASCII bytes limit exceeded/)
  } finally {
    context.mock.restoreAll()
    syncBuiltinESMExports()
  }
  assert.throws(() => parsePsfAscii(dcText.padEnd(PSF_ASCII_LIMITS.bytes - 1) + 'Ω'), /bytes limit exceeded/)
})

test('PSF ASCII reads the checked descriptor, detects size changes and closes it on failure', context => {
  const file = join(temporary(context), 'sweep.dc')
  const originalStat = fs.fstatSync
  let mutate, checked
  context.mock.method(fs, 'fstatSync', fd => {
    const stat = originalStat(fd)
    checked = fd
    mutate()
    return stat
  })
  syncBuiltinESMExports()
  try {
    writeFileSync(file, dcText)
    mutate = () => {
      fs.renameSync(file, file + '.old')
      writeFileSync(file, 'replacement')
    }
    assert.deepEqual(readPsfAscii(file), parsePsfAscii(dcText))
    assert.throws(() => originalStat(checked), { code: 'EBADF' })
    for (const size of [dcText.length - 1, PSF_ASCII_LIMITS.bytes + 1]) {
      writeFileSync(file, dcText)
      mutate = () => fs.truncateSync(file, size)
      assert.throws(() => readPsfAscii(file), /size changed during read/)
      assert.throws(() => originalStat(checked), { code: 'EBADF' })
    }
  } finally {
    context.mock.restoreAll()
    syncBuiltinESMExports()
  }
})

test('PSF ASCII bounds sweep points and all VALUE cells independently', () => {
  const { points, cells } = PSF_ASCII_LIMITS
  const sweep = (row, count) => 'SWEEP\n"x"\nVALUE\n' + row.repeat(count) + 'END'
  const axis = '"x" 1\n'
  assert.equal(parsePsfAscii(sweep(axis, points)).vectors.x.length, points)
  assert.throws(() => parsePsfAscii(sweep(axis, points + 1)), /points limit exceeded/)
  const wide = axis + '"a" 1\n"b" 2\n"c" 3\n"d" (4 5)\n'
  const rows = Math.floor(cells / 5)
  assert.equal(parsePsfAscii(sweep(wide, rows)).vectors.d.length, rows)
  assert.throws(() => parsePsfAscii(sweep(wide, rows + 1)), /cells limit exceeded/)
})

test('L2 parses swept and scalar Spectre PSF ASCII, including quoted voltage names', () => {
  const scalar = parsePsfAscii('HEADER\nTYPE\nVALUE\n"out" "V" 1.8e+00\nEND')
  assert.deepEqual(scalar.vectors.out, [1.8])
  const tran = parsePsfAscii(transient(outputs).replaceAll('"out"', '"v(\\"out\\")"'))
  assert.equal(tran.sweep, 'time')
  assert.deepEqual(tran.vectors['v("out")'], outputs)
  const metrics = verifyInverterWaveforms({ tran, dc: parsePsfAscii(dcText) })
  assert.equal(metrics.voh, 1.8)
  assert.equal(metrics.vol, 0)
  assert.equal(metrics.swing, 1.8)
  assert.ok(Math.abs(metrics.tpHL - 1e-10) < 1e-20)
  assert.ok(Math.abs(metrics.tpLH - 1e-10) < 1e-20)
  assert.ok(Math.abs(metrics.vm - 0.9) < 1e-10)
  const dc = parsePsfAscii(dcText.replaceAll('"dc"', '"vin"').replaceAll(/"in" [^\n]+\n/g, ''))
  assert.ok(Math.abs(verifyInverterWaveforms({ dc }).vm - 0.9) < 1e-10)
})

test('L2 rejects partial samples, wrong polarity, insufficient swing and invalid delays', () => {
  assert.throws(() => parsePsfAscii(dcText.replace('END', '')), /Incomplete/)
  assert.throws(() => parsePsfAscii(dcText.replace('"out" 1.8', '')), /Misaligned/)
  assert.throws(() => parsePsfAscii(dcText.replace('"out" 1.8', '"out" NaN')), /Invalid PSF number/)
  const check = (values, limits) => verifyInverterWaveforms({ tran: parsePsfAscii(transient(values)) }, limits)
  assert.throws(() => check(inputs), /polarity/)
  assert.throws(() => check(inputs.map(value => 1.8 - value)), /Invalid tpHL/)
  assert.throws(() => check(outputs, { maxDelay: 50e-12 }), /Invalid tpHL/)
  assert.throws(() => check(outputs.map(value => value * 0.5)), /insufficient swing/)
  assert.throws(() => check(outputs.with(6, 0).with(7, 0)), /crossings/)
  assert.throws(() => check(outputs.with(6, 1).with(7, 1)), /did not settle/)
  const dc = parsePsfAscii(dcText)
  dc.vectors.out.reverse()
  assert.throws(() => verifyInverterWaveforms({ dc }), /polarity/)
})

const repo = resolve(import.meta.dirname, '../..')
function execute(command, args) {
  const result = spawnSync(command, args, {
    cwd: repo, encoding: 'utf8', timeout: 10000, env: { ...process.env, NOVOSENSE_EDA_FORCE_UNAVAILABLE: '1' },
  })
  assert.ifError(result.error)
  return result
}

test('CLI permits only explicit no-EDA skips, never skips CLI errors', () => {
  const run = (...args) => execute(process.execPath, ['scripts/verify-eda.mjs', ...args])
  const skipped = run('--json', '--allow-skip')
  assert.equal(skipped.status, 0)
  assert.equal(JSON.parse(skipped.stdout).status, 'SKIPPED')
  assert.match(run('--allow-skip').stdout, /^SKIPPED\(no-eda\): /)
  const failure = run('--json')
  assert.equal(failure.status, 1)
  assert.equal(JSON.parse(failure.stdout).code, 'E_EDA_UNAVAILABLE')
  assert.match(run().stderr, /E_EDA_UNAVAILABLE/)
  const invalid = run('--json', '--allow-skip', '--unknown')
  assert.equal(invalid.status, 1)
  assert.equal(JSON.parse(invalid.stdout).code, 'E_EDA_VERIFY')
})

test('verify eda forwards options and retains SKIPPED or FAIL in the receipt', context => {
  const path = join(temporary(context), 'receipt.json')
  const run = (...args) => execute('./scripts/verify', ['eda', '--receipt', path, '--json', ...args])
  const skipped = run('--allow-skip', '--cds-lib', '/missing/cds.lib', '--pdk-lib', 'smic18mmrf', '--with-virtuoso')
  assert.equal(skipped.status, 0, skipped.stderr)
  const receipt = JSON.parse(readFileSync(path, 'utf8'))
  assert.deepEqual(receipt, JSON.parse(skipped.stdout))
  assert.equal(receipt.steps[0].status, 'SKIPPED')
  assert.match(receipt.steps[0].summary, /^SKIPPED\(no-eda\)/)
  const failed = run()
  assert.equal(failed.status, 1)
  assert.equal(JSON.parse(failed.stdout).steps[0].status, 'FAIL')
  assert.match(failed.stderr, /E_EDA_UNAVAILABLE/)
})

test('parsePsfAscii parses real Spectre complex AC tuples and verifyRcAcWaveform checks -3dB fc', () => {
  const acPsf = `HEADER
"analysis type" "ac"
SWEEP
"freq" "sweep"
TRACE
"out" "V"
VALUE
"freq" 1.0e+06
"out" (9.99842e-01 -1.25644e-02)
"freq" 1.0e+07
"out" (9.84454e-01 -1.23710e-01)
"freq" 3.98107e+07
"out" (7.99823e-01 -4.00133e-01)
"freq" 6.30957e+07
"out" (6.14000e-01 -4.86831e-01)
"freq" 1.0e+08
"out" (3.87727e-01 -4.87232e-01)
"freq" 1.58489e+08
"out" (2.01345e-01 -4.01005e-01)
END`
  const parsed = parsePsfAscii(acPsf)
  assert.equal(parsed.sweep, 'freq')
  assert.equal(parsed.vectors.out.length, 6)
  assert.ok(Math.abs(parsed.vectors.out[0].mag - 1) < 1e-3)
  const rc = verifyRcAcWaveform(parsed, { expectedFcHz: 79.58e6, tolerance: 0.05 })
  assert.ok(rc.fcHz > 75e6 && rc.fcHz < 84e6)
  assert.throws(() => verifyRcAcWaveform(parsed, { expectedFcHz: 10e6, tolerance: 0.05 }), /AC fcHz/)
})

test('verifyOpampAcDc and verifyPvtCorners compute multi-spec gates, FoM, and reject partial failures', () => {
  const makeAc = (gainLin, ugbHz, pmDeg) => {
    const phiRad = ((-180 + pmDeg) * Math.PI) / 180
    return {
      sweep: 'freq',
      vectors: {
        freq: [1e2, 1e5, ugbHz, 1e9],
        out: [
          { re: gainLin, im: 0, mag: gainLin, phaseDeg: 0 },
          { re: gainLin / 10, im: -gainLin / 10, mag: gainLin / 7, phaseDeg: -45 },
          { re: Math.cos(phiRad), im: Math.sin(phiRad), mag: 1, phaseDeg: -180 + pmDeg },
          { re: 0.05, im: -0.05, mag: 0.07, phaseDeg: -150 },
        ],
      },
    }
  }
  const dcOp = { sweep: undefined, vectors: { 'VDD:p': [-100e-6] } }
  const good = verifyOpampAcDc({ ac: makeAc(1000, 15e6, 65), dcOp }, { minGainDb: 55, minUgbHz: 10e6, minPmDeg: 60, maxPowerW: 0.5e-3, vdd: 1.8, loadCapF: 2e-12 })
  assert.equal(good.fullSpecPass, true)
  assert.equal(good.passRatio, 1)
  assert.ok(good.metrics.fomSmallSignal > 250)

  const badPm = verifyOpampAcDc({ ac: makeAc(1000, 15e6, 38), dcOp }, { minGainDb: 55, minUgbHz: 10e6, minPmDeg: 60, maxPowerW: 0.5e-3 })
  assert.equal(badPm.fullSpecPass, false)
  assert.equal(badPm.passedCount, 3)
  assert.equal(badPm.totalCount, 4)

  const pvtFail = verifyPvtCorners([{ corner: 'tt', fullSpecPass: true }, { corner: 'ss', fullSpecPass: false }], ['tt', 'ss', 'ff'])
  assert.equal(pvtFail.fullPvtPass, false)
  assert.deepEqual(pvtFail.missing, ['ff'])
  assert.deepEqual(pvtFail.failedCorners, ['ss'])
})

test('snapshotDirectoryTree and diffDirectorySnapshots detect nested additions and mutations', context => {
  const dir = temporary(context)
  writeFileSync(join(dir, 'orig.txt'), 'v1')
  const before = snapshotDirectoryTree(dir)
  mkdirSync(join(dir, 'sub'), { recursive: true })
  writeFileSync(join(dir, 'sub/trash.raw'), 'data')
  writeFileSync(join(dir, 'orig.txt'), 'v2')
  const diff = diffDirectorySnapshots(before, snapshotDirectoryTree(dir))
  assert.equal(diff.unchanged, false)
  assert.deepEqual(diff.added, ['sub/trash.raw'])
  assert.deepEqual(diff.modified, ['orig.txt'])
})
