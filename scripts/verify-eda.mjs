#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { parsePsfAscii, verifyInverterWaveforms, verifyNetlistDevices, verifySpectreRunRecord } from './lib/eda-verifier.mjs'

const started = performance.now()
const read = path => readFileSync(path, 'utf8')
const isFile = path => statSync(path, { throwIfNoEntry: false })?.isFile()

class Unavailable extends Error {}

function findPdk(options) {
  const lib = options['pdk-lib'] ?? 'smic18mmrf'
  const explicit = options['cds-lib'] ?? process.env.NOVOSENSE_EDA_VERIFY_CDS_LIB
  const candidates = explicit ? [resolve(explicit)] : ['virtuoso_workspace', 'virtuoso_workspace_test']
    .map(workspace => join(homedir(), 'Workspace_IC261', workspace, 'cds.lib'))
  for (const cdsLib of candidates) {
    if (!isFile(cdsLib)) continue
    for (const line of read(cdsLib).split('\n')) {
      const entry = /^\s*DEFINE\s+(\S+)\s+(?:"([^"]+)"|(\S+))/i.exec(line)
      if (entry?.[1] !== lib) continue
      const library = resolve(dirname(cdsLib), entry[2] ?? entry[3])
      if (!['n18', 'p18'].every(cell => existsSync(join(library, cell, 'symbol')))) continue
      const model = join(dirname(realpathSync(library)), 'smic18mmrf_model.scs')
      if (isFile(model)) return { lib, cdsLib, model }
    }
  }
  throw new Unavailable(`Missing ${lib} (n18, p18, smic18mmrf_model.scs) in ${candidates.join(', ')}; specify --cds-lib`)
}

function testbench(model, dut) {
  if (/["\r\n]/.test(model)) throw new Error('Invalid Spectre model path')
  return `simulator lang=spectre
include "${model}" section=tt
${dut}
VDD (vdd 0) vsource dc=1.8
VIN (in 0) vsource type=pulse val0=0 val1=1.8 delay=1n rise=50p fall=50p width=2n period=5n dc=0
CL (out 0) capacitor c=10f
save in out
saveOptions options save=selected
dcOp dc dev=VIN param=dc start=0 stop=1.8 step=0.02
tran tran stop=5n maxstep=10p
`
}

function waveform(rawDir, extension) {
  const files = readdirSync(rawDir).filter(file => file.endsWith(extension))
  if (files.length !== 1) throw new Error(`Expected one ${extension} waveform, found ${files.length}`)
  return parsePsfAscii(read(join(rawDir, files[0])))
}

async function smoke(sim, { lib, cdsLib, model }, workspaceDir, signal) {
  const userSimDir = join(workspaceDir, 'sim')
  const context = { sessionId: 'verify-eda', workspaceDir, signal }
  const oceanPool = new sim.OceanPool({ userSimDir, pdkHostDir: join(workspaceDir, 'pdk-host'), idleTtlSec: 0 })
  const spectre = new sim.SpectreService({ userSimDir })
  try {
    const devices = [
      { instance_name: 'MN0', lib, cell: 'n18', params: { w: '2u', l: '180n' }, pin_nets: { D: 'out', G: 'in', S: '0', B: '0' } },
      { instance_name: 'MP0', lib, cell: 'p18', params: { w: '4u', l: '180n' }, pin_nets: { D: 'out', G: 'in', S: 'vdd', B: 'vdd' } },
    ]
    const pdk = new sim.PdkNetlistService({ userSimDir, oceanPool })
    const generated = await pdk.generate({ cds_lib: cdsLib, devices, timeout_sec: 120 }, context)
    if (generated.clamped_param_count) throw new Error(`CDF clamped: ${JSON.stringify(generated.clamped_params)}`)
    const dut = read(generated.netlist_path)
    const checked = verifyNetlistDevices(dut, devices.map(device => ({
      name: device.instance_name, model: device.cell, params: { ...device.params, m: 1 },
    })), { diffusionLength: '480n' })
    const run = await spectre.run({ mode: 'scratch', netlist_content: testbench(model, dut), output_format: 'psfascii', timeout_sec: 60 }, context)
    const record = verifySpectreRunRecord(run.run_json_path)
    const metrics = verifyInverterWaveforms({
      tran: waveform(record.paths.raw_dir, '.tran'), dc: waveform(record.paths.raw_dir, '.dc'),
    }, { vdd: 1.8, minVoh: 1.7, maxVol: 0.1, maxDelay: 1e-9 })
    return {
      status: 'PASS', pdk: lib, spectre: record.simulator_version, devices: checked, metrics,
      clampedParams: generated.clamped_param_count, pdkWarnings: record.pdk_warning_count,
      netlistMs: generated.elapsed_ms, spectreMs: run.elapsed_ms,
    }
  } finally {
    await Promise.all([spectre.dispose(), oceanPool.dispose()])
  }
}

async function verify(options) {
  if (process.env.NOVOSENSE_EDA_FORCE_UNAVAILABLE === '1') throw new Unavailable('NOVOSENSE_EDA_FORCE_UNAVAILABLE=1')
  const pdk = findPdk(options)
  const plugin = new URL('../plugins/novosense-sim/lib/index.js', import.meta.url)
  if (!isFile(plugin)) throw new Error('Build the simulation plugin first: pnpm --dir plugins/novosense-sim build')
  const sim = await import(plugin)
  const probe = sim.buildEdaCommand('bash', ['-c', 'for tool in spectre ocean si; do command -v "$tool" >/dev/null || { echo "$tool"; exit 1; }; done'], sim.resolveEdaEnvScript())
  const result = spawnSync(probe.cmd, probe.args, { encoding: 'utf8', timeout: 10000 })
  if (result.status !== 0) throw new Unavailable(`Missing EDA tool or environment: ${result.stdout?.trim() || result.stderr?.trim() || result.error?.message}`)
  if (options['with-virtuoso']) throw new Error('--with-virtuoso: live Xvfb hook is not installed; run Tier A without this flag')
  const controller = new AbortController()
  const cancel = () => controller.abort()
  const workspace = mkdtempSync('/tmp/novosense-verify-eda-')
  process.once('SIGINT', cancel)
  process.once('SIGTERM', cancel)
  try {
    return await smoke(sim, pdk, workspace, controller.signal)
  } finally {
    process.off('SIGINT', cancel)
    process.off('SIGTERM', cancel)
    rmSync(workspace, { recursive: true, force: true })
    if (existsSync(workspace)) throw new Error(`EDA cleanup failed: ${workspace}`)
  }
}

let report, options
try {
  options = parseArgs({ options: {
    json: { type: 'boolean' }, 'allow-skip': { type: 'boolean' }, 'with-virtuoso': { type: 'boolean' },
    'cds-lib': { type: 'string' }, 'pdk-lib': { type: 'string' },
  } }).values
  report = await verify(options)
} catch (error) {
  if (error instanceof Unavailable && options?.['allow-skip']) {
    report = { status: 'SKIPPED', reason: error.message }
  } else {
    report = { status: 'FAIL', code: error instanceof Unavailable ? 'E_EDA_UNAVAILABLE' : 'E_EDA_VERIFY', reason: error.message }
    process.exitCode = 1
  }
}
report.elapsedMs = Math.round(performance.now() - started)
if (options?.json || process.argv.includes('--json')) console.log(JSON.stringify(report))
else if (report.code) console.error(`${report.code}: ${report.reason}`)
else if (report.status === 'SKIPPED') console.log(`SKIPPED(no-eda): ${report.reason}`)
else console.log(`PASS ${report.pdk} Spectre ${report.spectre}: ${JSON.stringify(report.metrics)} (${report.elapsedMs} ms)`)
