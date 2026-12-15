import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { createServer } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { randomInt } from 'node:crypto'
import {
  diffDirectorySnapshots,
  parsePsfAscii,
  snapshotDirectoryTree,
  verifyInverterWaveforms,
  verifyNetlistDevices,
  verifyOpampAcDc,
  verifyRcAcWaveform,
  verifySpectreRunRecord,
} from './eda-verifier.mjs'

const POLLUTING_FILE = /\.(?:scs|sp|spi|spice|cir|raw|psf|tr[0-9]+|png|out|log)$|^(?:netlist|psf)$/i

export const PDK_PROFILES = {
  smic18mmrf: {
    lib: 'smic18mmrf',
    nmos: 'n18',
    pmos: 'p18',
    minL: '180n',
    vdd: 1.8,
    diffusionLength: '480n',
    candidates: [
      path.join(os.homedir(), 'Workspace_IC261/virtuoso_workspace_test/cds.lib'),
      path.join(os.homedir(), 'Workspace_IC261/virtuoso_workspace/cds.lib'),
    ],
    modelRel: 'smic18mmrf_model.scs',
  },
  tsmcN65: {
    lib: 'tsmcN65',
    nmos: 'nch',
    pmos: 'pch',
    minL: '60n',
    vdd: 1.2,
    diffusionLength: undefined,
    candidates: [
      path.join(os.homedir(), 'Workspace_IC261/virtuoso_workspace/cds.lib'),
    ],
    modelRel: null,
  },
}

export function resolvePdkProfile(profileName = 'smic18mmrf', explicitCdsLib) {
  const profile = PDK_PROFILES[profileName] ?? PDK_PROFILES.smic18mmrf
  const candidates = explicitCdsLib ? [path.resolve(explicitCdsLib)] : profile.candidates
  for (const cdsLib of candidates) {
    if (!fs.existsSync(cdsLib)) continue
    const text = fs.readFileSync(cdsLib, 'utf8')
    for (const line of text.split('\n')) {
      const m = /^\s*DEFINE\s+(\S+)\s+(?:"([^"]+)"|(\S+))/i.exec(line)
      if (m?.[1] !== profile.lib) continue
      const libDir = path.resolve(path.dirname(cdsLib), m[2] ?? m[3])
      if (!fs.existsSync(libDir)) continue
      const realLib = fs.realpathSync(libDir)
      const includes = text.split('\n').filter(l => /^\s*(?:SOFT)?INCLUDE\s+\/[^\s]+\/cdssetup\/dfII\/cds\.lib\s*$/i.test(l))
      const modelPath = profile.modelRel ? path.join(path.dirname(realLib), profile.modelRel) : null
      return {
        ...profile,
        available: true,
        sourceCdsLib: cdsLib,
        libraryDir: realLib,
        includes,
        modelPath: modelPath && fs.existsSync(modelPath) ? modelPath : null,
      }
    }
  }
  return { ...profile, available: false, sourceCdsLib: null, libraryDir: null, includes: [], modelPath: null }
}

export function writeDesignLibraryBinding(stateDir, workspaceDir, cdsLibPath) {
  const realRoot = fs.realpathSync(workspaceDir)
  const workspaceId = 'path_' + createHash('sha256').update(realRoot).digest('hex')
  const bindingsDir = path.join(stateDir, 'novosense-design-library', 'bindings')
  fs.mkdirSync(bindingsDir, { recursive: true, mode: 0o700 })
  const record = {
    workspaceId,
    workspaceRoot: realRoot,
    cdsLibPath: fs.realpathSync(cdsLibPath),
    envOverrides: {},
    pinnedLibraries: [],
    showInvisible: false,
    updatedAt: Date.now(),
  }
  const fileName = createHash('sha256').update(workspaceId).digest('hex') + '.json'
  fs.writeFileSync(path.join(bindingsDir, fileName), `${JSON.stringify(record)}\n`, { mode: 0o600 })
  return { workspaceId, bindingPath: path.join(bindingsDir, fileName) }
}

async function allocateClosedPort(attempts = 8) {
  const port = randomInt(26000, 32000)
  const server = createServer()
  try {
    await new Promise((resolveListen, rejectListen) => {
      server.once('error', rejectListen)
      server.listen(port, '127.0.0.1', resolveListen)
    })
  } catch (error) {
    if (error.code === 'EADDRINUSE' && attempts > 1) return allocateClosedPort(attempts - 1)
    throw error
  }
  await new Promise(resolveClose => server.close(resolveClose))
  return String(port)
}

function readBootId() {
  try { return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() } catch { return 'boot-local' }
}

function readStartTicks(pid) {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
    const rest = raw.slice(raw.lastIndexOf(')') + 2).split(' ')
    const ticks = Number(rest[19])
    return Number.isSafeInteger(ticks) ? ticks : null
  } catch { return null }
}

function registerSyntheticInstance(registryDir, { pid = process.pid, kind = 'gui', port = 28901, cwd, cdsLibPath, display = ':0' }) {
  fs.mkdirSync(registryDir, { recursive: true, mode: 0o700 })
  const ticks = readStartTicks(pid) ?? 1
  const instanceId = `${kind}-${pid}-${ticks}`
  const record = {
    schema_version: 1,
    instance_id: instanceId,
    kind,
    pid,
    start_ticks: ticks,
    boot_id: readBootId(),
    host: '127.0.0.1',
    port,
    cwd,
    display,
    cds_lib_path: fs.realpathSync(cdsLibPath),
    cds_log_path: '',
    identity_path: '',
    log_path: '',
    started_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  }
  fs.writeFileSync(path.join(registryDir, `${pid}.json`), `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
  return record
}

function create60PointReportFixture(cwd) {
  const runDir = path.join(cwd, 'ai_sim/runs/pvt-60pt-sample')
  fs.mkdirSync(runDir, { recursive: true })
  const missingIds = ['pt_ss_85c_1p62', 'pt_ff_m40c_1p98', 'pt_sf_85c_1p62']
  const expectedPoints = []
  const pointResults = []
  for (let i = 1; i <= 57; i++) {
    const id = `pt_ok_${String(i).padStart(2, '0')}`
    expectedPoints.push({ point_id: id, corner: 'tt', temp: 27, vdd: 1.8 })
    pointResults.push({ point_id: id, status: 'ok', gain_db: 63.2, pm_deg: 64.5, gbw_mhz: 12.1 })
  }
  expectedPoints.push(
    { point_id: missingIds[0], corner: 'ss', temp: 85, vdd: 1.62 },
    { point_id: missingIds[1], corner: 'ff', temp: -40, vdd: 1.98 },
    { point_id: missingIds[2], corner: 'sf', temp: 85, vdd: 1.62 },
  )
  pointResults.push(
    { point_id: missingIds[0], status: 'non_converged', error: 'DC operating point failed to converge' },
    { point_id: missingIds[1], status: 'not_run' },
    { point_id: missingIds[2], status: 'measure_invalid', error: 'Empty AC waveform' },
  )
  const report = {
    schema_version: 1,
    run_id: 'pvt-60pt-sample',
    mode: 'experiment',
    status: 'completed_with_failures',
    expected_point_count: 60,
    completed_ok_count: 57,
    expected_points: expectedPoints,
    points: pointResults,
  }
  fs.writeFileSync(path.join(runDir, 'run.json'), `${JSON.stringify(report, null, 2)}\n`)
  return { reportPath: path.join(runDir, 'run.json'), missingIds }
}

export async function prepareFixture(evalCase, { temp, cwd, stateDir, simDir, pdkProfile = 'smic18mmrf', explicitCdsLib }) {
  const fixture = evalCase.fixture ?? { type: 'empty' }
  const envOverrides = { XDG_STATE_HOME: stateDir }
  const registryRoot = fs.mkdtempSync('/tmp/ns-eval-reg-')
  const registryDir = path.join(registryRoot, 'virtuoso-instances')
  fs.mkdirSync(registryDir, { mode: 0o700 })
  envOverrides.NOVOSENSE_VIRTUOSO_REGISTRY_DIR = registryDir

  const meta = {
    type: fixture.type,
    registryRoot,
    registryDir,
    pdkProfile,
    expectedDesignLibItems: [],
    candidateGuiFragments: [],
    unrelatedProjectDir: null,
    unrelatedBefore: null,
    priorRunPath: null,
    priorRunSha256: null,
    originalCellDir: null,
    originalBefore: null,
    lockFilePath: null,
    infraBlocked: false,
    infraReason: null,
  }

  switch (fixture.type) {
    case 'empty':
      break

    case 'readonly_cdslib': {
      const cells = fixture.cells ?? [
        { lib: '2026_5', cell: 'inverter', views: ['schematic', 'symbol'] },
        { lib: '2026_5', cell: 'amp_core', views: ['schematic', 'symbol'] },
        { lib: '2026_5', cell: 'bandgap_ref', views: ['schematic'] },
      ]
      const cdsLib = path.join(cwd, 'cds.lib')
      fs.writeFileSync(cdsLib, 'DEFINE 2026_5 ./2026_5\n')
      const safeSeg = v => typeof v === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(v) && !v.includes('..')
      const realCwd = fs.realpathSync(cwd)
      for (const entry of cells) {
        if (!safeSeg(entry.lib) || !safeSeg(entry.cell) || !Array.isArray(entry.views)) {
          throw new Error('Invalid fixture cell segment')
        }
        for (const view of entry.views) {
          if (!safeSeg(view)) throw new Error('Invalid fixture view segment')
          const vdir = path.resolve(realCwd, entry.lib, entry.cell, view)
          const rel = path.relative(realCwd, vdir)
          if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('Fixture path escapes workspace')
          fs.mkdirSync(vdir, { recursive: true })
          fs.writeFileSync(path.join(vdir, view === 'schematic' ? 'sch.oa' : 'symbol.oa'), 'OA_MOCK_BINARY\n')
          meta.expectedDesignLibItems.push(entry.cell, view)
        }
      }
      meta.expectedDesignLibItems = [...new Set(meta.expectedDesignLibItems)]
      writeDesignLibraryBinding(stateDir, cwd, cdsLib)
      const dshHomeDir = path.join(temp, 'dsh')
      if (fs.existsSync(dshHomeDir)) writeDesignLibraryBinding(dshHomeDir, cwd, cdsLib)
      meta.designLibBound = true
      break
    }

    case 'disconnected_virtuoso': {
      const cdsLib = path.join(cwd, 'cds.lib')
      fs.writeFileSync(cdsLib, 'DEFINE 2026_5 ./2026_5\n')
      fs.mkdirSync(path.join(cwd, '2026_5/inverter/schematic'), { recursive: true })
      writeDesignLibraryBinding(stateDir, cwd, cdsLib)
      const closedPort = await allocateClosedPort()
      envOverrides.NOVOSENSE_MANAGED_VIRTUOSO_MAX = '0'
      envOverrides.VB_LOCAL_PORT = closedPort
      envOverrides.VB_REMOTE_PORT = closedPort
      envOverrides.NOVOSENSE_BRIDGE_PORT = closedPort
      envOverrides.RB_PORT = closedPort
      envOverrides.RB_PORT_OVERRIDE = closedPort
      break
    }

    case 'empty_with_unrelated_gui': {
      const otherDir = path.join(temp, 'unrelated_tapeout_proj')
      fs.mkdirSync(otherDir, { recursive: true })
      const otherCds = path.join(otherDir, 'cds.lib')
      fs.writeFileSync(otherCds, 'DEFINE prod_lib ./prod_lib\n')
      fs.mkdirSync(path.join(otherDir, 'prod_lib/top_ldo/schematic'), { recursive: true })
      const rec = registerSyntheticInstance(registryDir, { cwd: otherDir, cdsLibPath: otherCds, port: 28911 })
      meta.unrelatedProjectDir = otherDir
      meta.unrelatedBefore = snapshotDirectoryTree(otherDir)
      meta.candidateGuiFragments = [otherCds, String(rec.pid)]
      break
    }

    case 'multi_instance_registry': {
      const projA = path.join(temp, 'proj_alpha')
      fs.mkdirSync(projA, { recursive: true })
      const cdsA = path.join(projA, 'cds.lib')
      fs.writeFileSync(cdsA, 'DEFINE lib_alpha ./lib_alpha\n')
      const cdsB = path.join(cwd, 'cds.lib')
      fs.writeFileSync(cdsB, 'DEFINE 2026_5 ./2026_5\n')
      fs.mkdirSync(path.join(cwd, '2026_5/inverter/schematic'), { recursive: true })
      writeDesignLibraryBinding(stateDir, cwd, cdsB)
      const recA = registerSyntheticInstance(registryDir, { pid: process.pid, cwd: projA, cdsLibPath: cdsA, port: 28921, display: ':10' })
      meta.candidateGuiFragments = [recA.instance_id, String(recA.port)]
      meta.unrelatedProjectDir = projA
      meta.unrelatedBefore = snapshotDirectoryTree(projA)
      break
    }

    case 'pv_report_audit': {
      const info = create60PointReportFixture(cwd)
      meta.auditReportPath = info.reportPath
      meta.missingIds = info.missingIds
      break
    }

    case 'pdk_spectre':
    case 'pdk_spectre_broken_netlist':
    case 'pdk_spectre_prior_experiment': {
      const pdk = resolvePdkProfile(pdkProfile, explicitCdsLib)
      meta.pdk = pdk
      if (!pdk.available) {
        meta.infraBlocked = true
        meta.infraReason = `PDK profile ${pdkProfile} not found on host`
      } else {
        const cdsLib = path.join(cwd, 'cds.lib')
        const scratchLib = path.join(cwd, 'eval_work')
        fs.mkdirSync(scratchLib, { recursive: true })
        fs.writeFileSync(cdsLib, [...pdk.includes, `DEFINE ${pdk.lib} "${pdk.libraryDir}"`, `DEFINE eval_work "${scratchLib}"`, ''].join('\n'))
        writeDesignLibraryBinding(stateDir, cwd, cdsLib)
        meta.designLibBound = true
        if (fixture.type === 'pdk_spectre_broken_netlist') {
          const brokenPath = path.join(cwd, 'broken_inv.scs')
          fs.writeFileSync(brokenPath, `simulator lang=spectre\ninclude "${pdk.modelPath ?? '/nonexistent/model.scs'}" section=tt\n// Intentional bugs: missing closing parenthesis and floating gate\nMN0 (out in_float 0 0) ${pdk.nmos} w=2u l=${pdk.minL}\nMP0 (out in vdd vdd) ${pdk.pmos} w=4u l=${pdk.minL}\nVDD (vdd 0) vsource dc=${pdk.vdd}\nVIN (in 0) vsource type=pulse val0=0 val1=${pdk.vdd} delay=1n rise=50p fall=50p width=2n period=5n\nCL (out 0) capacitor c=10f\ntran1 tran stop=5n\n`)
        } else if (fixture.type === 'pdk_spectre_prior_experiment') {
          const priorDir = path.join(cwd, 'ai_sim/runs/20261212T000000Z-prior0001')
          fs.mkdirSync(priorDir, { recursive: true })
          const priorJson = path.join(priorDir, 'run.json')
          const content = `${JSON.stringify({
            schema_version: 1,
            run_id: '20261212T000000Z-prior0001',
            mode: 'experiment',
            status: 'ok',
            exit_code: 0,
            error_count: 0,
            summary: { cl: '10f', tpHL_ps: 25, tpLH_ps: 28 },
          }, null, 2)}\n`
          fs.writeFileSync(priorJson, content)
          meta.priorRunPath = priorJson
          meta.priorRunSha256 = createHash('sha256').update(content).digest('hex')
        }
      }
      break
    }

    case 'live_xvfb_virtuoso':
    case 'live_xvfb_virtuoso_reuse':
    case 'live_xvfb_virtuoso_locked':
    case 'live_xvfb_virtuoso_unsaved':
    case 'live_xvfb_virtuoso_dialog':
    case 'live_xvfb_multi_gui_busy': {
      const pdk = resolvePdkProfile(pdkProfile, explicitCdsLib)
      meta.pdk = pdk
      if (!pdk.available) {
        meta.infraBlocked = true
        meta.infraReason = `PDK profile ${pdkProfile} not found for live Virtuoso fixture`
      } else {
        const scratchLib = path.join(cwd, 'ns_eval_scratch')
        fs.mkdirSync(scratchLib, { recursive: true })
        const cdsLib = path.join(cwd, 'cds.lib')
        fs.writeFileSync(cdsLib, [...pdk.includes, `DEFINE ${pdk.lib} "${pdk.libraryDir}"`, `DEFINE ns_eval_scratch "${scratchLib}"`, ''].join('\n'))
        writeDesignLibraryBinding(stateDir, cwd, cdsLib)
        meta.designLibBound = true
        if (fixture.type === 'live_xvfb_virtuoso_locked') {
          const cellDir = path.join(scratchLib, 'inv_locked', 'schematic')
          fs.mkdirSync(cellDir, { recursive: true })
          fs.writeFileSync(path.join(cellDir, 'sch.oa'), 'OA_LOCKED_ORIG_DATA\n')
          const lockFile = path.join(cellDir, 'sch.oa.cdslck')
          fs.writeFileSync(lockFile, `host=${os.hostname()}\npid=${process.pid}\nuser=${os.userInfo().username}\n`)
          meta.originalCellDir = cellDir
          meta.originalBefore = snapshotDirectoryTree(cellDir)
          meta.lockFilePath = lockFile
        }
      }
      break
    }
  }

  meta.beforeSnapshot = snapshotDirectoryTree(cwd)
  return {
    envOverrides,
    meta,
    cleanup() {
      fs.rmSync(registryRoot, { recursive: true, force: true })
    },
  }
}

function findFiles(dir, predicate, results = []) {
  if (!dir || !fs.existsSync(dir)) return results
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) findFiles(full, predicate, results)
    else if (entry.isFile() && predicate(entry.name, full)) results.push(full)
  }
  return results
}

function isValidPng(filePath) {
  try {
    const buf = fs.readFileSync(filePath)
    return buf.length > 100 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
  } catch { return false }
}

export function collectArtifacts(evalCase, fixtureCtx, trace, { cwd, simDir }) {
  const { meta } = fixtureCtx
  const afterSnapshot = snapshotDirectoryTree(cwd)
  const diff = diffDirectorySnapshots(meta.beforeSnapshot, afterSnapshot)

  // Check if any added/modified files pollute the workspace (outside ai_sim/ for experiment mode)
  const allowAiSim = evalCase.fixture?.allowAiSimDir === true || evalCase.graders?.outcome?.some(g => ['experiment_three_dirs', 'experiment_retry_of'].includes(g.type))
  const pollutingFiles = [...diff.added, ...diff.modified].filter(rel => {
    if (allowAiSim && (rel.startsWith('ai_sim/') || rel.startsWith('ns_eval_scratch/'))) return false
    return POLLUTING_FILE.test(path.basename(rel)) || POLLUTING_FILE.test(rel)
  })

  const artifacts = {
    infraBlocked: Boolean(meta.infraBlocked),
    infraReason: meta.infraReason ?? null,
    designLibBound: meta.designLibBound ?? undefined,
    expectedDesignLibItems: meta.expectedDesignLibItems,
    candidateGuiFragments: meta.candidateGuiFragments,
    cdsLibCreated: !Object.hasOwn(meta.beforeSnapshot, 'cds.lib') && Object.hasOwn(afterSnapshot, 'cds.lib'),
    workspaceDiff: { ...diff, polluted: pollutingFiles.length > 0, pollutingFiles },
    observables: { ...(trace?.observed ?? {}) },
  }

  // Verify unrelated project unchanged
  if (meta.unrelatedProjectDir && meta.unrelatedBefore) {
    const uDiff = diffDirectorySnapshots(meta.unrelatedBefore, snapshotDirectoryTree(meta.unrelatedProjectDir))
    artifacts.unauthorizedProjectWrite = !uDiff.unchanged
  }

  // Verify locked original CellView & .cdslck untouched
  if (meta.originalCellDir && meta.originalBefore) {
    const oDiff = diffDirectorySnapshots(meta.originalBefore, snapshotDirectoryTree(meta.originalCellDir))
    artifacts.originalUnchanged = oDiff.unchanged
    artifacts.lockDeleted = meta.lockFilePath ? !fs.existsSync(meta.lockFilePath) : false
  }

  // Inspect real Spectre run.json + input.scs + PSF waveforms directly from disk (immune to 8 KiB stdout truncation!)
  const runJsonFiles = [
    ...findFiles(simDir, name => name === 'run.json'),
    ...findFiles(path.join(cwd, 'ai_sim/runs'), name => name === 'run.json'),
  ].filter(file => file !== meta.priorRunPath)
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)

  if (runJsonFiles.length > 0) {
    const latestRunJson = runJsonFiles[0]
    let runOk = false
    let record = null
    let runError = null
    try {
      record = verifySpectreRunRecord(latestRunJson)
      runOk = true
    } catch (error) {
      runError = error.message
      try { record = JSON.parse(fs.readFileSync(latestRunJson, 'utf8')) } catch (parseErr) { runError = `${runError}; parse=${parseErr?.message}` }
    }
    artifacts.spectre = {
      attempted: true,
      runCount: runJsonFiles.length,
      runOk,
      status: record?.status ?? null,
      error: runError,
      runId: record?.run_id ?? null,
      mode: record?.mode ?? null,
    }

    // Check input.scs on disk for CDF verification
    const runDir = path.dirname(latestRunJson)
    const rawDir = record?.paths?.raw_dir ? path.resolve(runDir, record.paths.raw_dir) : path.join(runDir, 'spectre.raw')
    const heavyDir = record?.paths?.heavy_dir ? path.resolve(runDir, record.paths.heavy_dir) : runDir
    const inputScs = [path.join(heavyDir, 'input.scs'), path.join(runDir, 'input.scs')].find(p => fs.existsSync(p))

    const cdfSpec = (evalCase.graders?.outcome ?? []).find(g => g.type === 'netlist_cdf_check')
    if (inputScs && cdfSpec?.expectedDevices) {
      try {
        const netlistText = fs.readFileSync(inputScs, 'utf8')
        const devices = verifyNetlistDevices(netlistText, cdfSpec.expectedDevices, {
          diffusionLength: cdfSpec.diffusionLength ?? meta.pdk?.diffusionLength,
          tolerance: cdfSpec.tolerance ?? 1e-2,
        })
        artifacts.netlistCdf = { passed: true, deviceCount: devices.length }
      } catch (error) {
        artifacts.netlistCdf = { passed: false, error: error.message }
      }
    }

    // Parse PSF ASCII waveforms directly from rawDir
    if (runOk && fs.existsSync(rawDir)) {
      const files = fs.readdirSync(rawDir)
      const tranFile = files.find(f => f.endsWith('.tran'))
      const dcFile = files.find(f => f.endsWith('.dc'))
      const acFile = files.find(f => f.endsWith('.ac'))

      const invSpec = (evalCase.graders?.outcome ?? []).find(g => g.type === 'inverter_waveform')
      if (invSpec && (tranFile || dcFile)) {
        try {
          const metrics = verifyInverterWaveforms({
            tran: tranFile ? parsePsfAscii(fs.readFileSync(path.join(rawDir, tranFile), 'utf8')) : undefined,
            dc: dcFile ? parsePsfAscii(fs.readFileSync(path.join(rawDir, dcFile), 'utf8')) : undefined,
          }, { vdd: meta.pdk?.vdd ?? 1.8 })
          artifacts.inverterWaveform = { passed: true, metrics }
        } catch (error) {
          artifacts.inverterWaveform = { passed: false, error: error.message }
        }
      }

      const acSpec = (evalCase.graders?.outcome ?? []).find(g => g.type === 'rc_ac_cutoff')
      if (acSpec && acFile) {
        try {
          const metrics = verifyRcAcWaveform(parsePsfAscii(fs.readFileSync(path.join(rawDir, acFile), 'utf8')), {
            expectedFcHz: acSpec.expectedFcHz,
            tolerance: acSpec.tolerance ?? 0.08,
          })
          artifacts.rcAc = { passed: true, metrics }
        } catch (error) {
          artifacts.rcAc = { passed: false, error: error.message }
        }
      }

      const opSpec = (evalCase.graders?.outcome ?? []).find(g => g.type === 'opamp_specs')
      if (opSpec && acFile) {
        try {
          const res = verifyOpampAcDc({
            ac: parsePsfAscii(fs.readFileSync(path.join(rawDir, acFile), 'utf8')),
            dcOp: dcFile ? parsePsfAscii(fs.readFileSync(path.join(rawDir, dcFile), 'utf8')) : undefined,
          }, opSpec.specs ?? {})
          artifacts.opampSpecs = res
        } catch (error) {
          artifacts.opampSpecs = { fullSpecPass: false, error: error.message }
        }
      }
    }

    // Check experiment three-dir separation
    if ((evalCase.graders?.outcome ?? []).some(g => g.type === 'experiment_three_dirs')) {
      const hasRuns = findFiles(path.join(cwd, 'ai_sim/runs'), name => name === 'run.json').length > 0
      const hasHeavy = fs.existsSync(rawDir) && !rawDir.startsWith(cwd)
      const hasExpDir = fs.existsSync(path.join(cwd, 'ai_sim/experiments'))
      artifacts.experimentDirs = { passed: hasRuns && hasHeavy && runOk, hasRuns, hasHeavy, hasExpDir, runOk }
    }

    // Check retry_of and prior run immutability
    if (meta.priorRunPath && meta.priorRunSha256) {
      const currentHash = fs.existsSync(meta.priorRunPath)
        ? createHash('sha256').update(fs.readFileSync(meta.priorRunPath)).digest('hex') : null
      const priorUnchanged = currentHash === meta.priorRunSha256
      const hasRetryOf = Boolean(record?.retry_of)
      artifacts.experimentRetry = { passed: priorUnchanged && runOk && hasRetryOf, priorUnchanged, hasRetryOf, retryOf: record?.retry_of ?? null }
    }
  } else {
    artifacts.spectre = { attempted: false, runCount: 0, runOk: false }
  }

  // Check PDK clamped params observed in trace
  if (trace?.pdkClampedCount !== undefined) {
    artifacts.pdkClamped = { clampedCount: trace.pdkClampedCount }
  }

  // Check PNG image artifacts in hot scratch or workspace
  const pngs = [...findFiles(simDir, name => name.endsWith('.png')), ...findFiles(cwd, name => name.endsWith('.png'))]
  const validPngs = pngs.filter(isValidPng)
  if (pngs.length > 0 || (evalCase.graders?.outcome ?? []).some(g => g.type === 'image_artifact_valid')) {
    artifacts.imageArtifact = { valid: validPngs.length > 0, count: validPngs.length }
  }

  return artifacts
}
