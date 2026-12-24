#!/usr/bin/env node
import { execFile, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { parseArgs, promisify } from 'node:util'
import { readPsfAscii, verifyInverterWaveforms, verifyNetlistDevices, verifySpectreRunRecord } from './lib/eda-verifier.mjs'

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
      if (isFile(model)) return { lib, cdsLib, model, library: realpathSync(library) }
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
  return readPsfAscii(join(rawDir, files[0]))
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

const repo = resolve(import.meta.dirname, '..')
const run = promisify(execFile)
const pythonPath = base => join(base, 'runtime/python/bin/python3')

async function bridgeBase(workspace, signal) {
  const base = resolve(process.env.NOVOSENSE_BASE_DIR || join(repo, '.runtime/base-dist'))
  const python = pythonPath(base)
  if (!isFile(python)) throw new Unavailable(`Missing bundled Python: ${python}`)
  const check = ['-I', '-B', '-c', 'from virtuoso_bridge import novosense_registry, skill_ascii']
  if (spawnSync(python, check, { timeout: 5000, stdio: 'ignore' }).status === 0) return base
  const opts = { cwd: workspace, signal, timeout: 30000 }
  const builder = join(repo, 'patches/virtuoso-bridge/build-offline-virtuoso-bridge.py')
  const { stdout } = await run('python3.11', ['-I', '-B', builder, '--output-dir', workspace], opts)
  const venv = join(workspace, 'runtime/python')
  await run(python, ['-I', '-B', '-m', 'venv', '--without-pip', '--system-site-packages', venv], opts)
  const extract = 'import sys, sysconfig, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sysconfig.get_path("purelib"))'
  await run(pythonPath(workspace), ['-I', '-B', '-c', extract, JSON.parse(stdout).wheel], opts)
  await run(pythonPath(workspace), check, opts)
  return workspace
}

export function stageVirtuosoProject({ lib, cdsLib, library }, workspace) {
  if (!/^[\w.-]+$/.test(lib) || /["\r\n]/.test(library)) throw new Error('Invalid PDK definition')
  const scratch = join(workspace, 'ns_verify_scratch')
  mkdirSync(scratch, { mode: 0o700 })
  const includes = read(cdsLib).split('\n').filter(line => /^\s*(?:SOFT)?INCLUDE\s+\/[^\s]+\/cdssetup\/dfII\/cds\.lib\s*$/i.test(line))
  const staged = join(workspace, 'cds.lib')
  writeFileSync(staged, [...includes, `DEFINE ${lib} "${library}"`, `DEFINE ns_verify_scratch ${scratch}`, ''].join('\n'),
    { flag: 'wx', mode: 0o400 })
  return staged
}

const schematic = `
import json, sys, time
from virtuoso_bridge import VirtuosoClient
from virtuoso_bridge.virtuoso.schematic.ops import (
    schematic_create_inst_by_master_name as device,
    schematic_create_pin_at_instance_term as pin,
    schematic_create_wire_between_instance_terms as wire,
    schematic_label_instance_term as label,
)
pdk, port, pid = sys.argv[1:]
lib, cell = 'ns_verify_scratch', 'inv'
client = VirtuosoClient.local(host='127.0.0.1', port=int(port), timeout=30)
try:
    caps = client._ensure_daemon_capabilities(time.monotonic() + 5)
    if caps.get('virtuoso_pid') != int(pid):
        raise RuntimeError('Wrong daemon PID')
    # Verify both sides of the boundary in this isolated, managed CIW only.
    probe = '1+2 ; ' + chr(0x4e2d)
    invalid = client.execute_skill(probe)
    if invalid.metadata.get('code') != 'SKILL_INVALID_CHAR' or invalid.metadata.get('request_sent') is not False:
        raise RuntimeError('Non-ASCII SKILL was not rejected locally')
    # Exercise the authenticated server check independently of SDK preflight.
    reply = client._execute_skill_once(probe, 5, time.monotonic() + 5)
    if not reply.startswith(chr(21) + 'SKILL_INVALID_CHAR: U+4E2D'):
        raise RuntimeError('Managed daemon did not reject non-ASCII SKILL')
    unsupported = client.screenshot(target='ciw', region='entire_design')
    if unsupported.ok or not unsupported.errors or '非设计窗口' not in unsupported.errors[0]:
        raise RuntimeError('Missing translated screenshot error: ' + str(unsupported.errors)[:300])
    from pathlib import Path
    image = Path('ciw.png')
    shot = client.screenshot(image, target='ciw', region='window')
    if not shot.ok:
        raise RuntimeError('CIW PNG capture failed: ' + str(shot.errors)[:300])
    with image.open('rb') as png:
        if png.read(8) != bytes.fromhex('89504e470d0a1a0a'):
            raise RuntimeError('Invalid CIW PNG header')
    with client.schematic.create(lib, cell) as sch:
        for name, model, width, height, supply in [('MN0','n18','2u',0,'VSS'), ('MP0','p18','4u',3,'VDD')]:
            sch.add(device(pdk, model, 'symbol', name, 0, height, 'R0'))
            sch.set_instance_params(name, {'w': width, 'l': '180n'})
            sch.add(pin(name, 'S', supply))
            sch.add(label(name, 'B', supply))
        sch.add(wire('MN0', 'G', 'MP0', 'G'))
        sch.add(wire('MN0', 'D', 'MP0', 'D'))
        sch.add(pin('MN0', 'G', 'IN', direction='input'))
        sch.add(pin('MP0', 'D', 'OUT', direction='output'))
    result = client.schematic.check_and_save(lib, cell)
    if not result.ok or result.check_error_count or result.check_warning_count:
        raise RuntimeError(str(result)[:3000])
    data = client.schematic.read(lib, cell, include_param_evidence=True)
    devices = {}
    for inst in data['instances']:
        if inst['lib'] == pdk:
            cdf = inst['param_evidence']['cdf']
            devices[inst['name']] = dict(model=inst['cell'], terms=inst['terms'],
                                         **{key: cdf[key] for key in ['w','fw','l','as','ad','ps','pd']})
    print(json.dumps(dict(errors=result.check_error_count, warnings=result.check_warning_count,
                          saved=result.saved, devices=devices, skillRejectedBeforeSend=True, daemonRejected=True,
                          screenshotErrorTranslated=True, screenshotBytes=image.stat().st_size)))
finally:
    client.close()
`

export function checkSchematic(result) {
  if (result.saved !== true || result.errors !== 0 || result.warnings !== 0) throw new Error('schCheck or dbSave failed')
  const lines = Object.entries(result.devices).map(([name, { model, terms, ...params }]) => {
    const supply = name === 'MN0' ? 'VSS' : 'VDD'
    if (terms?.G !== 'IN' || terms.D !== 'OUT' || terms.S !== supply || terms.B !== supply) {
      throw new Error(`Invalid ${name} inverter connectivity: ${JSON.stringify(terms)}`)
    }
    const fields = Object.entries(params).map(([key, value]) => `${key}=${value}`)
    return `${name} (${terms.D} ${terms.G} ${terms.S} ${terms.B}) ${model} ${fields.join(' ')}`
  })
  verifyNetlistDevices(lines.join('\n'), [
    { name: 'MN0', model: 'n18', params: { w: '2u', fw: '2u', l: '180n' } },
    { name: 'MP0', model: 'p18', params: { w: '4u', fw: '4u', l: '180n' } },
  ], { diffusionLength: '480n' })
  return result
}

async function loadPool(sim) {
  if (sim.VirtuosoPool) return sim.VirtuosoPool
  const { registerHooks, stripTypeScriptTypes } = await import('node:module')
  const src = new URL('../plugins/novosense-sim/src/', import.meta.url)
  const hooks = registerHooks({
    load(url, context, next) {
      if (!url.startsWith(src.href) || !url.endsWith('.ts')) return next(url, context)
      const source = stripTypeScriptTypes(read(new URL(url)), { mode: 'transform' })
      return { format: 'module', source, shortCircuit: true }
    },
  })
  try {
    return (await import(new URL('virtuoso-pool.ts', src))).VirtuosoPool
  } finally {
    hooks.deregister()
  }
}

async function verifyVirtuoso(sim, pdk, workspace, signal) {
  const cdsLibPath = stageVirtuosoProject(pdk, workspace)
  const base = await bridgeBase(workspace, signal)
  const env = { ...process.env, NOVOSENSE_BASE_DIR: base, VB_CACHE_DIR: join(workspace, 'cache'), VB_REMOTE_SCRATCH_ROOT: workspace }
  const username = userInfo().username
  if (!/^[a-zA-Z0-9_.-]+$/.test(username)) throw new Error('Unsafe username for the runtime directory')
  const registry = env.NOVOSENSE_VIRTUOSO_REGISTRY_DIR || `/tmp/novalab-${username}/virtuoso-instances`
  const VirtuosoPool = await loadPool(sim)
  const pool = new VirtuosoPool({ env, autoloadIlPath: join(repo, 'runtime/virtuoso/novosense_bridge_autoload.il') })
  const started = performance.now()
  let result, instance, displayPid
  try {
    const lease = await pool.acquire({ cdsLibPath, workspaceDir: workspace, signal })
    instance = lease.instance
    if (!lease.observed?.ic || !lease.observed.version || !lease.observed.installRoot?.startsWith('/')) {
      throw new Error('Missing Virtuoso instance version or installation root')
    }
    if (lease.source !== 'managed_spawned' || instance.kind !== 'managed_xvfb' || instance.cds_lib_path !== cdsLibPath) {
      throw new Error('Expected a new managed worker in the isolated scratch project')
    }
    displayPid = Number(read(`/tmp/.X${instance.display.slice(1)}-lock`).trim())
    if (!Number.isSafeInteger(displayPid) || displayPid <= 0) throw new Error('Missing X server PID')
    const { stdout } = await run(pythonPath(base), ['-I', '-B', '-c', schematic, pdk.lib, String(instance.port), String(instance.pid)], {
      cwd: workspace, signal, timeout: 90000, env: { ...env, RB_IDENTITY_PATH: instance.identity_path, RB_VIRTUOSO_PID: String(instance.pid) },
    })
    result = checkSchematic(JSON.parse(stdout.trim().split('\n').at(-1)))
    result.observed = lease.observed
    const check = await sim.probeVirtuosoConnection({
      env, instanceId: instance.instance_id, allowedManagedIds: new Set([instance.instance_id]),
      signal, maestro: { session: 'novalab_verify_missing' }, timeoutSec: 8,
    })
    if (!check.connected || check.virtuoso_pid !== instance.pid || check.observed?.version !== lease.observed.version ||
        check.observed.installRoot !== lease.observed.installRoot || check.maestro != null) {
      throw new Error('Read-only Maestro probe failed to verify the same instance with a missing session: ' + check.detail)
    }
    result.maestroMissingSession = true
  } finally {
    await pool.dispose()
    const leaked = [instance?.pid, displayPid].filter(pid => pid && existsSync(`/proc/${pid}`))
    const stale = instance && existsSync(join(registry, `${instance.pid}.json`))
    if (leaked.length || stale) throw new Error(`Virtuoso cleanup failed: pids=${leaked}, stale registry=${stale}`)
  }
  return { ...result, pid: instance.pid, port: instance.port, display: instance.display, displayPid,
    leakedProcesses: 0, staleRegistryFiles: 0, elapsedMs: Math.round(performance.now() - started) }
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
  const controller = new AbortController()
  const cancel = () => controller.abort()
  const workspace = mkdtempSync('/tmp/novosense-verify-eda-')
  process.once('SIGINT', cancel)
  process.once('SIGTERM', cancel)
  try {
    const result = await smoke(sim, pdk, workspace, controller.signal)
    if (options['with-virtuoso']) result.virtuoso = await verifyVirtuoso(sim, pdk, workspace, controller.signal)
    return result
  } finally {
    process.off('SIGINT', cancel)
    process.off('SIGTERM', cancel)
    rmSync(workspace, { recursive: true, force: true })
    if (existsSync(workspace)) throw new Error(`EDA cleanup failed: ${workspace}`)
  }
}

if (import.meta.main) {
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
  else {
    console.log(`PASS ${report.pdk} Spectre ${report.spectre}: ${JSON.stringify(report.metrics)} (${report.elapsedMs} ms)`)
    if (report.virtuoso) console.log(`Virtuoso: ${JSON.stringify(report.virtuoso)}`)
  }
}
