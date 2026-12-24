import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSpectreTool, resolveSpectreLimits, scanSpectreLog, scanTreeActivity, SpectreService } from '../src/spectre.ts'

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
    const record = JSON.parse(readFileSync(res.run_json_path, 'utf8'))
    expect(record.extra_args).toEqual(extras)
    expect(record.eda_env_script).toBe(script)
    expect(record.spectre_args).toEqual(readFileSync(join(res.heavy_dir, 'argv.txt'), 'utf8').trim().split('\n'))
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

  it('resolves relative includes from the submitted deck and fingerprints nested Spectre and AHDL dependencies', async () => {
    const dir = makeTemp()
    const decks = join(dir, 'decks with spaces')
    const dut = join(dir, 'dut')
    mkdirSync(decks)
    mkdirSync(dut)
    const model = 'module gain(); endmodule'
    const sub = 'ahdl_include "gain.va"\n'
    writeFileSync(join(dut, 'gain.va'), model)
    writeFileSync(join(dut, 'ota.scs'), sub)
    writeFileSync(join(decks, 'bench.scs'), [
      'simulator lang=spectre', 'include "../dut/ota.scs" section=tt', 'include "../dut/ota.scs" section=ss',
      '/*\ninclude "commented.scs"\n*/', 'include "absent.scs"', 'include "/dev/zero"',
    ].join('\n'))
    const bin = makeFakeSpectre(dir, `
while [[ "$1" != -I* ]]; do shift; done
base="\${1#-I}"
test -n "$base" && test "$PWD" != "$base"
deck="\${!#}"
relative=$(sed -n 's/^include "\\([^"]*\\)" section=tt.*/\\1/p' "$deck")
test -s "$base/$relative"
mkdir spectre.raw && echo wave > spectre.raw/point
`)
    const svc = new SpectreService({ userSimDir: dir, spectreBin: bin })
    const run = await svc.run({ netlist_path: 'decks with spaces/bench.scs', mode: 'experiment' }, { sessionId: 's', workspaceDir: dir })
    expect(run.status).toBe('ok')
    const record = JSON.parse(readFileSync(run.run_json_path, 'utf8'))
    expect(record.source_netlist).toBe(join(decks, 'bench.scs'))
    expect(existsSync(join(run.heavy_dir, '.source-dir'))).toBe(false)
    const hash = (data: string) => createHash('sha256').update(data).digest('hex')
    expect(record.dependencies).toEqual([
      { path: join(dut, 'ota.scs'), sha256: hash(sub), section: 'tt', status: 'ok' },
      { path: join(dut, 'ota.scs'), sha256: hash(sub), section: 'ss', status: 'ok' },
      { path: join(decks, 'absent.scs'), sha256: null, status: 'missing' },
      { path: '/dev/zero', sha256: null, status: 'unreadable' },
      { path: join(dut, 'gain.va'), sha256: hash(model), status: 'ok' },
    ])
    expect(record.dependencies_truncated).toBe(false)
  })

  it('streams through long lines and split comments, visits deep and cyclic decks once and keeps every section', async () => {
    const dir = makeTemp()
    const large = join(dir, 'large.scs')
    const text = ' '.repeat((1 << 20) - 1) + '/*\ninclude "ignored.scs"\n*/\n' +
      'R1 ' + '1'.repeat(2 << 20) + '\ninclude "first.scs"\n'
    writeFileSync(large, text)
    writeFileSync(join(dir, 'first.scs'), 'include "second.scs"')
    writeFileSync(join(dir, 'second.scs'), 'include "third.scs"')
    writeFileSync(join(dir, 'third.scs'), 'include "first.scs"')
    const svc = new SpectreService({ userSimDir: dir })
    const ctx = { sessionId: 's', workspaceDir: dir }
    const record = await svc.stage({ netlist_path: large }, ctx)
    expect(record.input_sha256).toBe(createHash('sha256').update(text).digest('hex'))
    expect(record.dependencies_truncated).toBe(false)
    expect(record.dependencies.map(d => d.path)).toEqual(['first.scs', 'second.scs', 'third.scs'].map(f => join(dir, f)))
    const inline = await svc.stage({ netlist_content: Array.from({ length: 80 }, (_, i) => 'include "' + large + '" section=s' + i).join('\n') }, ctx)
    expect(inline.dependencies).toHaveLength(83)
    expect(inline.dependencies[79]).toMatchObject({ section: 's79', sha256: record.input_sha256, status: 'ok' })
    expect(inline.dependencies_truncated).toBe(false)
  })

  it('follows a UTF-8 path split across chunks and preserves CR-only directives after a split comment', async () => {
    const dir = makeTemp()
    writeFileSync(join(dir, '模型.scs'), '// child')
    const prefix = 'include "'
    const first = ' '.repeat((1 << 20) - prefix.length - 1) + prefix + '模型.scs"\r'
    const text = first + '/*'.padEnd((2 << 20) - Buffer.byteLength(first) - 1) +
      '*/\rparameters value="/*"\rahDl_include "模型.scs" section=ss'
    const service = new SpectreService({ userSimDir: dir })
    writeFileSync(join(dir, 'source.scs'), text)
    const record = await service.stage({ netlist_path: 'source.scs' }, { sessionId: 's', workspaceDir: dir })
    expect(record.dependencies).toMatchObject([
      { path: join(dir, '模型.scs'), status: 'ok' },
      { path: join(dir, '模型.scs'), section: 'ss', status: 'ok' },
    ])
    expect(record.dependencies_truncated).toBe(false)
  })

  it('reads a shared model once per deck, including when two corners use the same path', async () => {
    const dir = makeTemp()
    const model = join(dir, 'model.scs')
    const checkDependency = vi.fn()
    const svc = new SpectreService({ userSimDir: dir })
    const ctx = { sessionId: 's', workspaceDir: dir, checkDependency }
    const input = { netlist_content: 'include "' + model + '" section=tt\ninclude "' + model + '" section=ss' }
    writeFileSync(model, '// first')
    const first = await svc.stage(input, ctx)
    expect(checkDependency).toHaveBeenCalledTimes(1)
    writeFileSync(model, '// other')
    const second = await svc.stage(input, ctx)
    expect(checkDependency).toHaveBeenCalledTimes(2)
    expect(second.dependencies[0].sha256).not.toBe(first.dependencies[0].sha256)
  })

  it('tracks includes after star comments and separates comments from split quoted paths', async () => {
    const dir = makeTemp()
    mkdirSync(join(dir, 'lib'))
    writeFileSync(join(dir, 'lib/model.scs'), '// model')
    writeFileSync(join(dir, 'next.scs'), '// extra')
    const start = '* /* PDK header\n  * /* ignored\nparameters a="/*"\n'
    const text = start + ' '.repeat((1 << 20) - start.length - 16) +
      'include "lib//model.scs" /* ignored\ninclude "ghost.scs"\n*/\ninclude next.scs//corner'
    const service = new SpectreService({ userSimDir: dir })
    const ctx = { sessionId: 's', workspaceDir: dir }
    writeFileSync(join(dir, 'source.scs'), text)
    const record = await service.stage({ netlist_path: 'source.scs' }, ctx)
    expect(record.dependencies.map(d => d.path)).toEqual([join(dir, 'lib/model.scs'), join(dir, 'next.scs')])
    expect(record.dependencies_truncated).toBe(false)
    for (const netlist_content of ['* /* header\n.lib "unsupported" tt', '/* unterminated\ninclude "hidden"']) {
      expect((await service.stage({ netlist_content }, ctx)).dependencies_truncated).toBe(true)
    }
  })

  it('terminates directory symlink cycles while keeping each distinct alias for revalidation', async () => {
    const dir = makeTemp()
    symlinkSync(dir, join(dir, 'sub'))
    const model = join(dir, 'a.scs')
    writeFileSync(model, 'include "sub/a.scs"')
    const service = new SpectreService({ userSimDir: dir })
    const record = await service.stage({ netlist_content: 'include "' + model + '"' }, { sessionId: 's', workspaceDir: dir })
    expect(record.dependencies.map(d => d.path)).toEqual([model, join(dir, 'sub/a.scs')])
    expect(record.input_scan?.files.slice(1).map(f => f.actual)).toEqual([model, model])
  })

  it('does not publish a record that is too large for the job store to reopen', async () => {
    const dir = makeTemp()
    const svc = new SpectreService({ userSimDir: dir })
    const input = {
      netlist_content: 'test',
      expected_points: [{ point_id: 'tt', spec_criteria: 'x'.repeat(8 << 20) }],
    }
    await expect(svc.prepare(input, { sessionId: 's', workspaceDir: dir })).rejects.toThrow(/run.json.*8 MiB/)
    expect(readdirSync(join(dir, 'scratch'))).toEqual([])
  })

  it('rejects devices and directories before copying or spawning', async () => {
    const dir = makeTemp()
    const svc = new SpectreService({ userSimDir: dir })
    const ctx = { sessionId: 's', workspaceDir: dir }
    const spawn = vi.spyOn(managed, 'spawnManaged')
    for (const path of [dir, '/dev/zero']) {
      await expect(svc.run({ netlist_path: path }, ctx)).rejects.toThrow(/regular file/)
    }
    expect(spawn).not.toHaveBeenCalled()
  })

  it.each(['dispose', 'cancelSession'] as const)('handles %s during disk preparation before spawning', async operation => {
    const dir = makeTemp()
    const svc = new SpectreService({ userSimDir: dir, spectreBin: '/bin/true' })
    const spawn = vi.spyOn(managed, 'spawnManaged')
    const result = svc.run({ netlist_content: 'test' }, { sessionId: 's', workspaceDir: dir })
    await (operation === 'dispose' ? svc.dispose() : svc.cancelSession('s'))
    const run = await result
    expect(run.status).toBe('cancelled')
    expect(existsSync(join(run.heavy_dir, '.active'))).toBe(false)
    expect(spawn).not.toHaveBeenCalled()
  })

  it('counts every diagnostic occurrence while keeping bounded distinct samples in the result and run record', async () => {
    const dir = makeTemp()
    const bin = makeFakeSpectre(dir, `
for i in {1..75}; do
  echo "ERROR (SPECTRE-1): error $i"
  echo "WARNING (CMI-2): out of range $i"
  echo "ERROR (SPECTRE-1): error $i"
done > spectre.out
`)
    const svc = new SpectreService({ userSimDir: dir, spectreBin: bin })
    const run = await svc.run({ netlist_content: 'test' }, { sessionId: 's', workspaceDir: dir })
    for (const result of [run, JSON.parse(readFileSync(run.run_json_path, 'utf8'))]) {
      expect(result).toMatchObject({ error_count: 150, pdk_warning_count: 75, truncated: true })
      expect(result.errors).toHaveLength(20)
      expect(new Set(result.errors).size).toBe(20)
      expect(result.pdk_warnings).toHaveLength(20)
    }
  })

  it('observes waveform writes past entry 500 and changes to the raw directory itself', async () => {
    const raw = makeTemp()
    for (let i = 0; i < 550; i++) writeFileSync(join(raw, 'wave' + i), '')
    const log = join(raw, 'spectre.out')
    const before = await scanTreeActivity(log, raw)
    expect(before.rawEntries).toBe(550)
    writeFileSync(join(raw, readdirSync(raw).at(-1)!), 'wave')
    const after = await scanTreeActivity(log, raw)
    expect(after.rawBytes - before.rawBytes).toBe(4)
    utimesSync(raw, new Date(0), new Date(0))
    expect((await scanTreeActivity(log, raw)).rawDirMtimeMs).not.toBe(after.rawDirMtimeMs)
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

  it('resolves named eda_profile, records eda_profile in run.json/result, and fails fast on unknown profile before allocation', async () => {
    const dir = makeTemp()
    const simDir = join(dir, 'sim')
    const ws = join(dir, 'ws')
    mkdirSync(join(ws, '.novalab'), { recursive: true, mode: 0o700 })
    const ic618 = join(dir, 'ic618.sh')
    const ic251 = join(dir, 'ic251.sh')
    writeFileSync(ic618, 'export SPECTRE_PROFILE_VER=21.1.0.618\n', { mode: 0o644 })
    writeFileSync(ic251, 'export SPECTRE_PROFILE_VER=25.1.0.100\n', { mode: 0o644 })
    writeFileSync(join(ws, '.novalab', 'eda-profile'), 'ic618\n', { mode: 0o644 })
    vi.stubEnv('NOVOSENSE_EDA_PROFILES', `ic618=${ic618},ic251=${ic251}`)

    const bin = makeFakeSpectre(dir, `
echo "Version $SPECTRE_PROFILE_VER" > spectre.out
mkdir -p spectre.raw
echo data > spectre.raw/dc
`)
    const svc = new SpectreService({ userSimDir: simDir, spectreBin: bin })
    const ctx = { sessionId: 's-prof', workspaceDir: ws }

    // Unknown profile fails fast BEFORE allocating simDir
    await expect(svc.run({ netlist_content: 'test', eda_profile: 'ic999' }, ctx)).rejects.toThrow(/Unknown EDA profile "ic999"/)
    expect(existsSync(simDir)).toBe(false)

    // Project file picks ic618
    const rProj = await svc.run({ mode: 'experiment', netlist_content: 'test' }, ctx)
    expect(rProj.ok).toBe(true)
    expect(rProj.eda_profile).toBe('ic618')
    expect(rProj.simulator_version).toBe('21.1.0.618')
    const recProj = JSON.parse(readFileSync(rProj.run_json_path, 'utf8'))
    expect(recProj.eda_profile).toBe('ic618')
    expect(recProj.eda_env_script).toBe(ic618)

    // Explicit eda_profile param overrides project file
    const rParam = await svc.run({ mode: 'scratch', netlist_content: 'test', eda_profile: 'ic251' }, ctx)
    expect(rParam.ok).toBe(true)
    expect(rParam.eda_profile).toBe('ic251')
    expect(rParam.simulator_version).toBe('25.1.0.100')
    const recParam = JSON.parse(readFileSync(rParam.run_json_path, 'utf8'))
    expect(recParam.eda_profile).toBe('ic251')
    expect(recParam.eda_env_script).toBe(ic251)
  })
})

describe('prepared Spectre jobs', () => {
  it('persists the snapshot and effective limits before spawning and uses the prepared local arguments', async () => {
    const dir = makeTemp()
    const bin = makeFakeSpectre(dir, `
test "$1" = "+aps" && test "$2" = "+mt=3" || exit 2
test "$(cat input.scs)" = "original" || exit 3
mkdir spectre.raw && echo data > spectre.raw/dc
`)
    const svc = new SpectreService({ userSimDir: dir, spectreBin: bin, maxTimeoutSec: 30 })
    const ctx = { sessionId: 's', workspaceDir: dir }
    const spawn = vi.spyOn(managed, 'spawnManaged')
    writeFileSync(join(dir, 'deck.scs'), 'original')
    const record = await svc.prepare({
      netlist_path: 'deck.scs', solver_mode: 'aps', threads: 3, timeout_sec: 60, stall_timeout_sec: 0,
    }, ctx)
    expect(spawn).not.toHaveBeenCalled()
    expect(existsSync(join(record.paths.heavy_dir, '.active'))).toBe(true)
    const saved = JSON.parse(readFileSync(record.paths.run_json, 'utf8'))
    expect(saved).toMatchObject({
      status: 'running', execution: 'local', threads: 3, timeout_sec: 30, stall_timeout_sec: 0,
      point_states: { default: 'not_run' },
    })
    writeFileSync(join(dir, 'deck.scs'), 'changed')
    const result = await svc.runPrepared(saved, ctx)
    expect(result).toMatchObject({ ok: true, run_id: record.run_id })
    expect(spawn.mock.lastCall?.[2]).toMatchObject({ maxWallTimeoutMs: 30000, stallTimeoutMs: 0 })
    expect(existsSync(join(record.paths.heavy_dir, '.active'))).toBe(false)
  })

  it('cancels a prepared job while queued and cleans its marker', async () => {
    const dir = makeTemp()
    const svc = new SpectreService({ userSimDir: dir, maxConcurrent: 1, spectreBin: makeFakeSpectre(dir, 'exec sleep 5') })
    const ctx = { sessionId: 's', workspaceDir: dir }
    const first = await svc.prepare({ netlist_content: 'a' }, ctx)
    const queued = await svc.prepare({ netlist_content: 'b' }, ctx)
    const spawn = vi.spyOn(managed, 'spawnManaged')
    const running = svc.runPrepared(first, ctx)
    const waiting = svc.runPrepared(queued, { ...ctx, sessionId: 'queued' })
    try {
      await svc.cancelSession('queued')
      expect((await waiting).status).toBe('cancelled')
      expect(existsSync(join(queued.paths.heavy_dir, '.active'))).toBe(false)
      expect(spawn.mock.calls.length).toBeLessThanOrEqual(1)
    } finally {
      await svc.dispose()
      await running
    }
  })

  it('rejects invalid or conflicting threads and unsupported cluster inputs before allocation', async () => {
    const dir = makeTemp()
    const svc = new SpectreService({ userSimDir: dir })
    const ctx = { sessionId: 's', workspaceDir: dir }
    for (const threads of [0, -1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(svc.prepare({ netlist_content: 'test', threads }, ctx)).rejects.toThrow(/threads/)
    }
    for (const arg of ['+mt', '+MT=3', '-mt', '+mt:8', '--threads=5']) {
      await expect(svc.prepare({ netlist_content: 'test', threads: 2, extra_args: [arg] }, ctx)).rejects.toThrow(/threads/)
    }
    for (const args of [{ extra_args: ['+aps'] }, { extra_args: [] }, { eda_profile: 'site' }]) {
      await expect(svc.prepare({ execution: 'cluster', netlist_content: 'test', ...args }, ctx)).rejects.toThrow(/extra_args|eda_profile/)
    }
    await expect(svc.prepare({ execution: 'cluster', netlist_path: 'with spaces/input.scs' }, ctx)).rejects.toThrow(/空白字符.*-I.*with spaces/)
    await expect(svc.run({ execution: 'cluster', netlist_content: 'test' }, ctx)).rejects.toThrow(/manager/)
    expect(readdirSync(dir)).toEqual([])
  })

  it('recovers a cluster experiment without the login EDA environment and waits for delayed output', async () => {
    const dir = makeTemp()
    const svc = new SpectreService({ userSimDir: dir, edaEnvScript: join(dir, 'missing.sh') })
    const ctx = { sessionId: 's', workspaceDir: dir }
    const record = await svc.prepare({
      execution: 'cluster', threads: 4, queue: 'rocky8', spectre: 'SPECTRE261', mode: 'experiment',
      netlist_content: 'test', expected_points: [{ point_id: 'tt' }, { point_id: 'ss' }],
    }, ctx)
    await expect(svc.runPrepared(record, ctx)).rejects.toThrow(/cluster/)
    await svc.dispose()
    const { log_path, raw_dir, run_json, heavy_dir } = record.paths
    const saved = JSON.parse(readFileSync(run_json, 'utf8'))
    expect(saved).toMatchObject({ execution: 'cluster', queue: 'rocky8', spectre: 'SPECTRE261', threads: 4 })
    expect(saved.spectre_args[0]).toBe('+mt=4')
    expect(saved.eda_env_script).toBeUndefined()
    expect(saved.eda_profile).toBeUndefined()
    const restarted = new SpectreService({ userSimDir: dir })
    const accounting = { job_id: '123', scheduler_state: 'COMPLETED', queue_ms: 75, solve_ms: 100 }
    writeFileSync(log_path, '')
    mkdirSync(raw_dir)
    writeFileSync(join(raw_dir, 'dc'), '')
    const done = restarted.finish({ ...saved, ...accounting }, 'ok', 0, 100)
    await new Promise(resolve => setTimeout(resolve, 25))
    writeFileSync(log_path, 'Version 26.1.0.100.isr1 64bit\n')
    await new Promise(resolve => setTimeout(resolve, 120))
    writeFileSync(join(raw_dir, 'dc'), 'data')
    expect(await done).toMatchObject({ ok: true, point_states: { tt: 'unverified', ss: 'unverified' } })
    expect(JSON.parse(readFileSync(run_json, 'utf8'))).toMatchObject({
      ...accounting, status: 'ok', simulator_version: '26.1.0.100.isr1', verification_state: 'unverified',
    })
    expect(existsSync(join(heavy_dir, '.active'))).toBe(false)
  })

  it.each(['Version 25.1.0', 'Version 26.10.0', 'unrecognized log', ''])('fails closed on cluster log %j', async log => {
    const dir = makeTemp()
    const svc = new SpectreService({ userSimDir: dir })
    const record = await svc.prepare({ execution: 'cluster', spectre: 'SPECTRE261', netlist_content: 'test' },
      { sessionId: 's', workspaceDir: dir })
    writeFileSync(record.paths.log_path, log)
    mkdirSync(record.paths.raw_dir)
    writeFileSync(join(record.paths.raw_dir, 'dc'), 'data')
    const result = await svc.finish(record, 'ok', 0, 50)
    expect(result).toMatchObject({ ok: false, status: 'error', point_states: { default: 'not_run' } })
    expect(result.errors[0]).toContain('SPECTRE261')
    expect(JSON.parse(readFileSync(record.paths.run_json, 'utf8')).status).toBe('error')
  })

  it('requires both a confirmed exit code and non-empty waveforms for cluster success', async () => {
    const dir = makeTemp()
    const svc = new SpectreService({ userSimDir: dir })
    const ctx = { sessionId: 's', workspaceDir: dir }
    const input = { execution: 'cluster', spectre: 'SPECTRE261', netlist_content: 'test' } as const
    const missingExit = await svc.prepare(input, ctx)
    expect(await svc.finish(missingExit, 'ok', null, 50)).toMatchObject({ ok: false, status: 'failed' })
    const emptyWave = await svc.prepare(input, ctx)
    writeFileSync(emptyWave.paths.log_path, 'Version 26.1.0.100')
    mkdirSync(emptyWave.paths.raw_dir)
    writeFileSync(join(emptyWave.paths.raw_dir, 'dc'), '')
    const result = await svc.finish(emptyWave, 'ok', 0, 50)
    expect(result.status).toBe('error')
    expect(result.errors[0]).toContain('non-empty waveform')
  })

  it('passes async inputs to the manager and renders a minimal receipt as JSON', async () => {
    const dir = makeTemp()
    const receipt = { ok: true, run_id: 'id', mode: 'scratch', status: 'queued', job_id: '42' }
    const manager = { run: vi.fn(async () => receipt) }
    const tool = createSpectreTool(new SpectreService({ userSimDir: dir }), () => dir, manager)
    const args = {
      execution: 'cluster', queue: 'rocky8', spectre: 'SPECTRE261', threads: 2, account: 'user',
      wait: false, wait_timeout_sec: 5, netlist_content: 'test',
    }
    const signal = new AbortController().signal
    expect(await tool.execute(args, { signal } as ToolRunContext)).toEqual(receipt)
    expect(manager.run).toHaveBeenCalledWith(args, { sessionId: 'default', workspaceDir: dir, signal })
    expect(tool.output.schema).toMatchObject({ additionalProperties: true, required: ['ok', 'run_id', 'mode', 'status'] })
    expect(tool.output.render(args, receipt)).toEqual([{ type: 'text', text: JSON.stringify(receipt) }])
    expect(readdirSync(dir)).toEqual([])
  })
})
