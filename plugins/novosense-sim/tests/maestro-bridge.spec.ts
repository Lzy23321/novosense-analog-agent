import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readCurrentBootId, readProcStartTicks } from '../src/virtuoso-registry.ts'

const worker = fileURLToPath(new URL('../templates/maestro_bridge.py', import.meta.url))
const python = resolve(process.env.NOVOSENSE_BASE_DIR || fileURLToPath(new URL('../../../.runtime/base-dist', import.meta.url)), 'runtime/python/bin/python3')
const run_id = '20261223T123456Z-abcdef1234567890'
const bridge_run_id = run_id.toLowerCase()
const history = 'Interactive.17'
const design = ['lib', 'cell', 'maestro']
const pid = process.pid
const start_ticks = readProcStartTicks(pid)
const request = {
  pid, port: 26077, start_ticks, boot_id: readCurrentBootId(), instance_id: `gui-${pid}-${start_ticks}`,
  session: 'mae_7', run_id, bridge_run_id, ic: 'IC261', version: 'IC26.1-64b.42', installRoot: '/eda/IC261',
  design, before: { design, threads: { tran: 2 } },
}

// Use the shipped Bridge manager, request-handle validation, SKILL parser and
// actual on-disk format. Only replace the GUI and the two sibling adapters.
const harness = String.raw`
import json, os, runpy, sys
from pathlib import Path
from types import SimpleNamespace as NS
from virtuoso_bridge import VirtuosoClient
sys.argv = sys.argv[1:]
req = json.loads(Path(sys.argv[1]).read_bytes())
pid = req["pid"]
def record(text):
    with (Path(req["root"]) / "trace").open("a") as stream:
        print(text, file=stream)
def reply(output, **metadata):
    return NS(ok=True, output=output, errors=[], metadata=metadata)
class CIW:
    def __init__(self, *, host, port, timeout):
        assert host == "127.0.0.1" and port == 26077 and timeout > 0
        record("connect")
        self.dialogs = self.requests = self.maestro = self
    def __enter__(self):
        return self
    def __exit__(self, *args):
        record("close")
    def enable_guard(self, **kwargs):
        assert kwargs["local_gui"] and kwargs["protect_inflight"]
        return NS(status="clear", target=NS(pid=pid))
    def get_session_state(self, **kwargs):
        return NS(context="gui", access="editing", session="mae_7", lib="lib", cell="cell", view="maestro")
    def execute_skill(self, code, **kwargs):
        if "getVersion(t)" in code:
            record("probe")
            assert 'getShellEnvVar("TMPDIR")' in code
            tmp = '"/tmp/runtime/worker/tmp"' if req.get("unsafe_tmp") else 'nil'
            return reply(f'({pid} "IC26.1-64b.42" "/eda/IC261" {tmp})')
        if code.startswith("procedure("):
            record("callback")
            return reply("t")
        assert not kwargs["retry_connect"]
        record(code)
        if "axlGetRunStatus" in code:
            assert 'axlGetRunStatus("mae_7" ?historyName "Interactive.17")' in code
            return reply("(1 3)")
        return reply("t")
    def get_history(self, name, *, session, timeout):
        assert name == "Interactive.17" and session == "mae_7"
        return NS(name=name)
    def run_simulation(self, **kwargs):
        record("start")
        if req.get("lost"):
            error = TimeoutError("private diagnostic")
            handle = dict(request_id="1"*32, daemon_instance="2"*32, virtuoso_pid=pid)
            error.result = reply("", request_handle=handle, request_sent=True, request_state="unknown")
            raise error
        return "Interactive.17"
    def receipt(self, handle, *, timeout):
        record("receipt " + handle.request_id)
        return reply('"Interactive.17"', request_handle=handle.model_dump(), request_state="completed")
def snapshot(client, req):
    print("private diagnostic")
    os.write(2, b"private diagnostic")
    if req.get("throw"):
        raise ValueError("private diagnostic")
    return {"design":["lib","cell","maestro"], "threads":{"tran":2}}
VirtuosoClient.local = CIW
sys.modules["maestro_policy"] = NS(snapshot=snapshot, apply_policy=lambda c,r:r["target"], restore_policy=lambda c,r:r["before"])
sys.modules["maestro_results"] = NS(collect=lambda c,r:{"collected":r["history"]})
runpy.run_path(sys.argv[0], run_name="__main__")
`

let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'maestro-bridge-')) })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

function invoke(action: string, patch: object = {}, direct = false) {
  const file = join(root, 'request.json')
  writeFileSync(file, JSON.stringify({ ...request, action, root, ...patch }), { mode: 0o600 })
  const args = direct ? [] : ['-c', harness]
  const result = spawnSync(direct ? 'python3.11' : python, ['-I', '-B', ...args, worker, file], {
    encoding: 'utf8', timeout: 5000, cwd: root,
  })
  expect(result.error).toBeUndefined()
  expect(result.signal).toBeNull()
  expect(result.stdout + result.stderr).not.toContain('private diagnostic')
  return result
}

function ok(action: string, patch?: object) {
  const result = invoke(action, patch)
  expect(result.status, result.stderr).toBe(0)
  expect(result.stderr).toBe('')
  expect(result.stdout).toMatch(/^\{[^\n]+\}\n$/)
  return JSON.parse(result.stdout)
}

function refused(action: string, patch: object = {}, direct = false) {
  const result = invoke(action, patch, direct)
  expect(result.status).toBe(1)
  expect(result.stdout).toBe('')
  expect(result.stderr.trim()).not.toBe('')
}
const trace = () => readFileSync(join(root, 'trace'), 'utf8').trim().split('\n')

it('rejects mismatched ids and non-private roots in isolated Python 3.11 before connecting', () => {
  refused('submit', { bridge_run_id: '../other' }, true)
  refused('snapshot', { root: tmpdir() }, true)
  refused('apply', { boot_id: 'earlier-boot' }, true)
})

describe('Maestro local worker', () => {
  beforeEach(({ skip }) => {
    writeFileSync(join(root, 'ready'), run_id, { mode: 0o600 })
    if (!existsSync(python)) {
      const reason = `缺少 Maestro 作业管理器所需的底座 Python ${python}`
      if (process.env.NOVOSENSE_TEST_MODE === 'release' || process.env.MODE === 'release' || process.env.NOVOSENSE_BASE_DIR) throw new Error(reason)
      // skip-reason: 开发模式可缺少底座 Bridge，发版时必须用真实管理器验收。
      skip(reason)
    }
  })

  it('routes policy calls, checks live session, version and design and suppresses raw failures', () => {
    expect(ok('snapshot')).toEqual(request.before)
    expect(ok('apply', { target: { threads: 1 } })).toEqual({ threads: 1 })
    expect(ok('restore')).toEqual(request.before)
    refused('snapshot', { throw: true })
    refused('submit', { mode: 'LSCS', unsafe_tmp: true })
    refused('apply', { session: 'mae_8' })
    refused('restore', { version: 'IC26.1-64b.41' })
    refused('submit', { design: ['lib', 'other', 'maestro'] })
    expect(trace()).not.toContain('start')
  }, 15000)

  it('refuses snapshot drift before the single start', () => {
    expect(ok('submit', { before: { design, threads: { tran: 1 } } }).state).toBe('failed')
    expect(trace()).not.toContain('start')
  })

  it('never submits twice and observes callbacks and logs without a CIW connection', () => {
    expect(ok('submit')).toEqual({ state: 'running', history })
    refused('submit')
    const initial = trace()
    expect(initial.filter(x => x === 'start')).toHaveLength(1)
    expect(ok('status')).toEqual({ state: 'running', history })
    appendFileSync(join(root, 'work', 'jobs', bridge_run_id, 'events.log'), 'private diagnostic\n')
    expect(ok('logs').log).toBe('submitted ' + history)
    const marker = join(root, 'work', 'jobs', bridge_run_id, 'completed')
    writeFileSync(marker, 'completed\nsession="wrong"\nhistory=17\n')
    expect(ok('status').state).toBe('unknown')
    writeFileSync(marker, 'completed\nsession="mae_7"\nhistory=17\n')
    expect(ok('cancel', { history })).toEqual({ state: 'completed', history })
    expect(ok('offline', { history })).toEqual({ collected: history })
    refused('offline', { history: 'Interactive.18' })
    expect(trace()).toEqual(initial)
  }, 15000)

  it('reconciles only the persisted handle, without SKILL, History inference or resubmission', () => {
    expect(ok('submit', { lost: true }).state).toBe('unknown')
    expect(ok('status')).toEqual({ state: 'unknown', history: null })
    const initial = trace()
    expect(ok('reconcile')).toEqual({ state: 'running', history })
    expect(ok('reconcile')).toEqual({ state: 'running', history })
    expect(trace()).toEqual([...initial, 'connect', 'receipt ' + '1'.repeat(32), 'close'])
  }, 15000)

  it('does not reconcile a replaced handle or guess a History from another request', () => {
    ok('submit', { lost: true })
    const file = join(root, 'manifests', bridge_run_id, 'manifest.json')
    const manifest = JSON.parse(readFileSync(file, 'utf8'))
    manifest.request_handle.request_id = '3'.repeat(32)
    writeFileSync(file, JSON.stringify(manifest))
    const initial = trace()
    refused('reconcile')
    refused('offline', { history })
    expect(trace()).toEqual(initial)
  })

  it('limits result and stop to the exact History, session, instance and single manifest', () => {
    ok('submit')
    refused('progress', { history: 'Interactive.18' })
    expect(ok('progress', { history })).toEqual({ completed: 1, total: 3 })
    refused('result', { history: 'Interactive.18' })
    expect(ok('result', { history })).toEqual({ collected: history })
    refused('cancel')
    refused('cancel', { history: '' })
    refused('cancel', { history, session: 'mae_8' })
    refused('cancel', { history, ic: 'IC618' })
    refused('cancel', { history, boot_id: 'other' })
    expect(ok('cancel', { history })).toEqual({ state: 'cancelling', history })
    mkdirSync(join(root, 'manifests', 'other'))
    refused('cancel', { history })
    const stops = trace().filter(x => x.includes('maeStopSimulation('))
    expect(stops).toHaveLength(1)
    expect(stops[0]).toContain('maeStopSimulation(?historyName list("Interactive.17") ?session "mae_7")')
  }, 15000)

  it('rejects symlinks in the callback namespace before reading a log', () => {
    ok('submit')
    const events = join(root, 'work', 'jobs', bridge_run_id, 'events.log')
    rmSync(events)
    symlinkSync(join(root, 'request.json'), events)
    refused('logs')
  })
})
