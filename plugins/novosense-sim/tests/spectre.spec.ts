import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { scanSpectreLog, SpectreService } from '../src/spectre.ts'

const temps: string[] = []
function makeTemp(): string {
  const d = mkdtempSync(join(tmpdir(), 'ns-spectre-test-'))
  temps.push(d)
  return d
}

function makeFakeSpectre(dir: string, body: string): string {
  const bin = join(dir, 'fake-spectre.sh')
  writeFileSync(bin, `#!/usr/bin/env bash\nset -euo pipefail\n${body}\n`, { mode: 0o755 })
  chmodSync(bin, 0o755)
  return bin
}

afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('SpectreService', () => {
  it('runs scratch mode with zero workspace writes, atomic run.json, and PDK warning scanning', async () => {
    const dir = makeTemp()
    const ws = join(dir, 'ws')
    const simDir = join(dir, 'sim')
    const bin = makeFakeSpectre(dir, `
raw=""; log=""
while (($#)); do
  case "$1" in
    -raw) raw="$2"; shift 2 ;;
    =log) log="$2"; shift 2 ;;
    *) shift ;;
  esac
done
mkdir -p "$raw"
cat > "$log" <<'LOG'
Cadence (R) Virtuoso (R) Spectre (R) Circuit Simulator
Version 26.1.0.100.isr1 64bit
WARNING (CMI-2104): MN0: Effective width is below minimum lmin/wmin bound and parameter clamped.
LOG
printf 'ok\n' > "$raw/tran.tran"
`)

    const svc = new SpectreService({ userSimDir: simDir, spectreBin: bin, pollIntervalMs: 40 })
    const res = await svc.run(
      { mode: 'scratch', netlist_content: 'simulator lang=spectre\nV1 (in 0) vsource dc=1\n', eda_env_script: undefined },
      { sessionId: 's1', workspaceDir: ws },
    )
    expect(res.ok).toBe(true)
    expect(res.status).toBe('ok')
    expect(res.simulator_version).toBe('26.1.0.100.isr1')
    expect(res.pdk_warning_count).toBe(1)
    expect(res.pdk_warnings[0]).toContain('CMI-2104')
    expect(existsSync(ws)).toBe(false)
    expect(existsSync(join(res.heavy_dir, '.active'))).toBe(false)

    const record = JSON.parse(readFileSync(res.run_json_path, 'utf8'))
    expect(record.status).toBe('ok')
    expect(record.mode).toBe('scratch')
    expect(record.point_states.default).toBe('ok')
  })

  it('writes experiment run.json into workspace with expected_points and retry_of', async () => {
    const dir = makeTemp()
    const ws = join(dir, 'ws')
    const simDir = join(dir, 'sim')
    const bin = makeFakeSpectre(dir, `
raw=""; log=""
while (($#)); do
  case "$1" in
    -raw) raw="$2"; shift 2 ;;
    =log) log="$2"; shift 2 ;;
    *) shift ;;
  esac
done
mkdir -p "$raw"
echo "Version 26.1.0" > "$log"
`)
    const svc = new SpectreService({ userSimDir: simDir, spectreBin: bin })
    const res = await svc.run(
      {
        mode: 'experiment',
        experiment_name: 'inv_pvt',
        retry_of: '20261209T000000Z-0000000000000001',
        expected_points: [{ point_id: 'tt_27' }, { point_id: 'ss_125' }],
        netlist_content: 'simulator lang=spectre\n',
      },
      { sessionId: 's1', workspaceDir: ws },
    )
    expect(res.ok).toBe(true)
    expect(res.run_json_path).toContain(join(ws, 'ai_sim', 'runs', res.run_id, 'run.json'))
    const record = JSON.parse(readFileSync(res.run_json_path, 'utf8'))
    expect(record.retry_of).toBe('20261209T000000Z-0000000000000001')
    expect(record.expected_points).toHaveLength(2)
    expect(record.point_states).toEqual({ tt_27: 'ok', ss_125: 'ok' })
  })

  it('keeps running while nested spectre.raw/.raw grows past stall_timeout_sec, and kills truly stalled process group', async () => {
    const dir = makeTemp()
    const ws = join(dir, 'ws')
    const simDir = join(dir, 'sim')

    // 1) Active writer (silent stdout, only writes to nested raw/.raw every 120ms for 600ms > 300ms stall_timeout)
    const activeBin = makeFakeSpectre(dir, `
raw=""; log=""
while (($#)); do
  case "$1" in
    -raw) raw="$2"; shift 2 ;;
    =log) log="$2"; shift 2 ;;
    *) shift ;;
  esac
done
mkdir -p "$raw/.raw"
echo "Version 26.1.0" > "$log"
for i in 1 2 3 4 5; do
  sleep 0.12
  echo "chunk $i" >> "$raw/.raw/tran.tran"
done
`)
    const svcActive = new SpectreService({ userSimDir: simDir, spectreBin: activeBin, pollIntervalMs: 50 })
    const okRes = await svcActive.run(
      { mode: 'scratch', netlist_content: 'simulator lang=spectre\n', stall_timeout_sec: 0.3 },
      { sessionId: 's1', workspaceDir: ws },
    )
    expect(okRes.ok).toBe(true)

    // 2) Truly stalled process with a child sleeper — both must be killed as a process group.
    const childPidFile = join(dir, 'child.pid')
    const stalledBin = makeFakeSpectre(dir, `
sleep 30 &
echo $! > "${childPidFile}"
wait
`)
    const svcStalled = new SpectreService({ userSimDir: simDir, spectreBin: stalledBin, pollIntervalMs: 40, graceMs: 200 })
    const stalledRes = await svcStalled.run(
      { mode: 'scratch', netlist_content: 'simulator lang=spectre\n', stall_timeout_sec: 0.25 },
      { sessionId: 's1', workspaceDir: ws },
    )
    expect(stalledRes.ok).toBe(false)
    expect(stalledRes.status).toBe('stalled')
    const childPid = Number(readFileSync(childPidFile, 'utf8').trim())
    expect(() => process.kill(childPid, 0)).toThrow()
  })

  it('kills simulation process group immediately when AbortSignal cancels conversation', async () => {
    const dir = makeTemp()
    const ws = join(dir, 'ws')
    const simDir = join(dir, 'sim')
    const childPidFile = join(dir, 'cancel-child.pid')
    const bin = makeFakeSpectre(dir, `
sleep 30 &
echo $! > "${childPidFile}"
wait
`)
    const svc = new SpectreService({ userSimDir: simDir, spectreBin: bin, pollIntervalMs: 40, graceMs: 200 })
    const ac = new AbortController()
    setTimeout(() => ac.abort(new Error('user stopped')), 200)
    const res = await svc.run(
      { mode: 'scratch', netlist_content: 'simulator lang=spectre\n', stall_timeout_sec: 0 },
      { sessionId: 's-cancel', workspaceDir: ws, signal: ac.signal },
    )
    expect(res.status).toBe('cancelled')
    expect(existsSync(join(res.heavy_dir, '.active'))).toBe(false)
    const childPid = Number(readFileSync(childPidFile, 'utf8').trim())
    expect(() => process.kill(childPid, 0)).toThrow()
  })

  it('scans ERROR, non-convergence, and PDK binning warnings cleanly', async () => {
    const dir = makeTemp()
    const log = join(dir, 'spectre.out')
    writeFileSync(log, [
      'Version 26.1.0.200',
      'WARNING (CMI-2211): M1: L is out of range for model bin n18.3.',
      'ERROR (SPECTRE-16385): No convergence achieved with the minimum time step specified.',
    ].join('\n'))
    const scan = await scanSpectreLog(log)
    expect(scan.simulatorVersion).toBe('26.1.0.200')
    expect(scan.nonConverged).toBe(true)
    expect(scan.errors).toHaveLength(1)
    expect(scan.pdkWarnings).toHaveLength(1)
  })
})
