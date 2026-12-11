import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSpectreTool, resolveSpectreLimits, scanSpectreLog, SpectreService } from '../src/spectre.ts'

import * as managed from '../src/process.ts'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'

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
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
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
      { mode: 'scratch', netlist_content: 'simulator lang=spectre\nV1 (in 0) vsource dc=1\n' },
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

  it.each([false, true])('records experiment point evidence, non-empty waveform = %s', async hasRaw => {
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
mkdir -p "$raw/nested"
touch "$raw/zero"
${hasRaw ? 'echo waveform > "$raw/nested/tran.tran"' : ''}
echo "Version 26.1.0" > "$log"
`)
    const svc = new SpectreService({ userSimDir: simDir, spectreBin: bin })
    const tool = createSpectreTool(svc, () => ws)
    const res = await tool.execute(
      {
        mode: 'experiment',
        experiment_name: 'inv_pvt',
        retry_of: '20261209T000000Z-0000000000000001',
        expected_points: [{ point_id: 'tt_27', params: { corner: 'tt', temp: 27 } }, { point_id: 'ss_125' }],
        netlist_content: 'simulator lang=spectre\n',
      },
      { signal: new AbortController().signal } as ToolRunContext,
    ) as Awaited<ReturnType<SpectreService['run']>>
    expect(res.ok).toBe(hasRaw)
    expect(res.status).toBe(hasRaw ? 'ok' : 'error')
    if (hasRaw) expect(res.verification_note).toMatch(/PSF.*measurement/)
    else expect(res.errors).toContain('Spectre exited 0 but produced no non-empty waveform files in spectre.raw')
    expect(res.run_json_path).toContain(join(ws, 'ai_sim', 'runs', res.run_id, 'run.json'))
    const record = JSON.parse(readFileSync(res.run_json_path, 'utf8'))
    expect(record.retry_of).toBe('20261209T000000Z-0000000000000001')
    expect(record.expected_points).toHaveLength(2)
    expect(record.expected_points[0].params).toEqual({ corner: 'tt', temp: 27 })
    const state = hasRaw ? 'unverified' : 'not_run'
    expect(record.point_states).toEqual({ tt_27: state, ss_125: state })
    expect(res.point_states).toEqual(record.point_states)
    expect(record.verification_note).toBe(res.verification_note)
  })

  it('uses host EDA settings, preserves solver options and places host paths last', async () => {
    const dir = makeTemp()
    const script = join(dir, 'site.sh')
    writeFileSync(script, 'export SPECTRE_SITE=active\n')
    vi.stubEnv('DSH_TEST_SETTING', 'private')
    vi.stubEnv('NOVOSENSE_GATEWAY_KEY', 'private')
    const bin = makeFakeSpectre(dir, `
[[ "$SPECTRE_SITE" == active && -z "\${DSH_TEST_SETTING-}" && -z "\${NOVOSENSE_GATEWAY_KEY-}" ]]
printf '%s\\n' "$@" > argv.txt
mkdir spectre.raw
echo data > spectre.raw/dc
`)
    const svc = new SpectreService({ userSimDir: dir, spectreBin: bin, edaEnvScript: script })
    const ctx = { sessionId: 's1', workspaceDir: dir }
    const extras = ['+aps', '+mt=8', '+preset=mx', '+errpreset=moderate', '+lqt', '-format', 'psfbin', '+rawfile']
    const res = await svc.run({ mode: 'experiment', netlist_content: 'test', expected_points: [{ point_id: 'tt' }], extra_args: extras }, ctx)
    expect(res.point_states).toEqual({ tt: 'ok' })
    expect(readFileSync(join(res.heavy_dir, 'argv.txt'), 'utf8').trim().split('\n')).toEqual([
      ...extras, '-format', 'psfascii', '-raw', res.raw_dir, '=log', res.log_path, join(res.heavy_dir, 'input.scs'),
    ])
    const noPoints = await svc.run({ netlist_content: 'test', expected_points: [] }, ctx)
    expect(noPoints.status).toBe('ok')
    expect(noPoints.point_states).toEqual({})
  })

  it('rejects reserved output options, NUL bytes and duplicate point IDs before allocation', async () => {
    const dir = makeTemp()
    const svc = new SpectreService({ userSimDir: dir })
    const ctx = { sessionId: 's1', workspaceDir: dir }
    for (const flag of ['=log', '=l', '+log', '+l', '-log', '-l', '--log', '-raw', '-r', '+raw', '+r', '--raw', '-o', '+checkpoint', '+cp', '-cp', '+savestate', '+ss', '+pbsr_checkpoint', '+pcp', '--checkpoint', '+ahdllibdir', '-ahdllibdir', '-ahdlshipdbdir', '-ahdllint_log', '-checklimitfile', '-cl', '+sensdata', '+python', '+py', '--python', '-slave', '-uwilib', '-clearcache', '-cc', '-outdir', '+outdir', '--outdir']) {
      for (const suffix of ['', '=dest', ':dest']) {
        const arg = flag.toUpperCase() + suffix
        await expect(svc.run({ netlist_content: 'test', extra_args: [arg] }, ctx)).rejects.toThrow(flag.toUpperCase())
      }
    }
    await expect(svc.run({ netlist_content: 'test', extra_args: ['abc\0def'] }, ctx)).rejects.toThrow(/NUL/)
    const duplicate = [{ point_id: 'tt' }, { point_id: 'tt' }]
    await expect(svc.run({ netlist_content: 'test', expected_points: duplicate }, ctx)).rejects.toThrow(/Duplicate point_id.*tt/)
    expect(readdirSync(dir)).toEqual([])
  })

  it.each(['ai_sim', 'ai_sim/runs'])('rejects a symlink in experiment records at %s', async component => {
    const ws = makeTemp()
    const outside = makeTemp()
    if (component.endsWith('/runs')) mkdirSync(join(ws, 'ai_sim'))
    symlinkSync(outside, join(ws, component))
    const svc = new SpectreService({ userSimDir: makeTemp() })
    await expect(svc.run({ mode: 'experiment', netlist_content: 'test' }, { sessionId: 's1', workspaceDir: ws }))
      .rejects.toThrow(/symlink/)
    expect(readdirSync(outside)).toEqual([])
  })

  it('keeps unlimited and seven-day wall times intact with the stall watchdog disabled', async () => {
    const dir = makeTemp()
    expect(resolveSpectreLimits({})).toEqual({ maxConcurrent: 8, maxTimeoutSec: 0 })
    expect(resolveSpectreLimits({ NOVOSENSE_SPECTRE_MAX_CONCURRENCY: '3' }).maxConcurrent).toBe(3)
    const bin = makeFakeSpectre(dir, 'mkdir spectre.raw && echo data > spectre.raw/dc')
    const svc = new SpectreService({ userSimDir: dir, spectreBin: bin, ...resolveSpectreLimits({}) })
    const spawn = vi.spyOn(managed, 'spawnManaged')
    for (const timeout of [undefined, 0, 604800]) {
      const result = await svc.run({ netlist_content: 'test', timeout_sec: timeout, stall_timeout_sec: 0 }, { sessionId: 's1', workspaceDir: dir })
      expect(result.ok).toBe(true)
      expect(spawn.mock.lastCall?.[2]).toMatchObject({ maxWallTimeoutMs: (timeout ?? 0) * 1000, stallTimeoutMs: 0 })
    }
  })

  it.each([0, 604800, 0.04])('honors the site ceiling and shorter requested timeout %s', async timeout => {
    const dir = makeTemp()
    vi.stubEnv('NOVOSENSE_SPECTRE_MAX_TIMEOUT_SEC', '0.1')
    const bin = makeFakeSpectre(dir, 'exec sleep 10')
    const svc = new SpectreService({ userSimDir: dir, spectreBin: bin, ...resolveSpectreLimits(), pollIntervalMs: 25, graceMs: 50 })
    const result = await svc.run({ netlist_content: 'test', timeout_sec: timeout, stall_timeout_sec: 0 }, { sessionId: 's1', workspaceDir: dir })
    expect(result.status).toBe('timed_out')
    expect(result.termination_reason).toContain(`(${timeout === 0.04 ? timeout : 0.1}s)`)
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
