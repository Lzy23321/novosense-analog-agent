import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { zstdCompressSync } from 'node:zlib';
import { analyzeSessionEvents, estimateCostUsd, evaluateRedlines, readVersions } from '../bench-session-report.mjs';

test('benchmark includes cache writes in totals and peak, and finds errors after long output', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-bench-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const events = [];
  const add = (type, data) => events.push({ type, time: events.length + 1, data: { turn: 1, ...data } });
  add('turn/start', {});
  add('assistant/message', { usage: { inputTokens: 10, cacheReadTokens: 20, cacheWriteTokens: 40, cacheCreationTokens: 200, outputTokens: 5 } });
  add('assistant/message', { usage: { cacheCreationTokens: 7 } });
  const result = (id, text, isError = false) => add('tool/result', {
    message: { toolCallId: id, isError, content: [{ type: 'text', text }] },
  });
  add('tool/call', { callId: 'one', name: 'bash' });
  result('one', 'working\n'.repeat(300) + 'Traceback (most recent call last)');
  add('tool/call', { callId: 'two', name: 'read' });
  result('two', 'example: ERROR: connection refused');
  add('tool/call', { callId: 'three', name: 'read' });
  result('three', 'access denied', true);
  add('turn/end', {});
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), Buffer.concat([
    zstdCompressSync('{"type":"session"}\n'),
    zstdCompressSync(events.map(event => JSON.stringify({ type: 'session_event', event })).join('\n')),
  ]));
  const script = fileURLToPath(new URL('../bench-session-report.mjs', import.meta.url));
  const report = execFileSync(process.execPath, [script, dir], { encoding: 'utf8' });
  assert.match(report, /工具等待 3ms · 工具 1 \/ 拒绝 0 \/ 脚本 1/);
  assert.match(report, /82 \(10 \/ 20 \/ 47 \/ 5\) \| 70 \| 2 \|/);
  assert.match(report, /82 \(10 新 \+ 20 缓存命中 \+ 47 缓存写入 \+ 5 输出\) \| 70 \| 2 \|/);
});

test('projected NDJSON counts usage once, preserves malformed tool calls and excludes documentation', () => {
  const report = analyzeSessionEvents([
    { type: 'status', phase: 'step_start' },
    { type: 'tool_call', tool: 'read', callId: 'read', input: { file_path: '/a/references/guide.md' } },
    { type: 'tool_result', callId: 'read', status: 'completed', result: 'Read-only file system' },
    { type: 'tool_call', tool: 'skill', input: { name: 'ns-spectre-run' } },
    { type: 'tool/call', data: { name: 'read', arguments: '{broken' } },
    { type: 'status', phase: 'step_end', usage: { inputTokens: 10, cacheReadTokens: 20, cacheWriteTokens: 3, outputTokens: 4 } },
  ], { model: 'deepseek-v4', prices: { input: 1, cacheRead: 2, cacheWrite: 3, output: 4 } });
  assert.equal(report.steps, 1);
  assert.equal(report.tools, 3);
  assert.equal(report.tokens.total, 37);
  assert.equal(report.costUsd, 75 / 1e6);
  assert.deepEqual(report.skills, ['ns-spectre-run']);
  assert.deepEqual(report.refs, ['guide.md']);
  assert.deepEqual(report.redlines, []);
  for (const model of ['deepseek', 'claude', 'gemini', 'gpt']) assert.ok(estimateCostUsd(report.tokens, model) > 0);
  assert.equal(estimateCostUsd(report.tokens, 'unknown'), null);
  assert.throws(() => estimateCostUsd(report.tokens, 'gpt', { input: -1 }), /Invalid price/);
});

test('same-scenario threshold is strictly above 20 percent for either metric', () => {
  const prior = { scenario: 'B3', tokens: { total: 100 }, totalMs: 1000 };
  const current = { scenario: 'B3', tokens: { total: 120 }, totalMs: 1200 };
  assert.equal(evaluateRedlines(current, prior).regression, false);
  assert.equal(evaluateRedlines({ ...current, totalMs: 1201 }, prior).timeRegression, true);
  assert.equal(evaluateRedlines({ ...current, tokens: { total: 121 } }, prior).tokenRegression, true);
  assert.equal(evaluateRedlines({ ...current, scenario: 'B2', totalMs: 9999 }, prior).regression, false);
});

test('CLI appends versioned JSONL, compares last matching scenario and returns 1 on all four redlines', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-bench-ledger-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ledger = path.join(dir, 'history', 'ledger.jsonl');
  const session = path.join(dir, 'session.jsonl');
  const cli = (scenario, ...flags) => spawnSync(process.execPath, [path.resolve(import.meta.dirname, '../bench-session-report.mjs'),
    session, '--json', '--scenario', scenario, '--append', ledger, '--prev-ledger', ledger, ...flags], { encoding: 'utf8' });
  const write = (inputTokens, ...events) => fs.writeFileSync(session, [
    { type: 'turn/start', time: 0, data: { turn: 1 } },
    { type: 'assistant/message', data: { usage: { inputTokens } } }, ...events,
    { type: 'turn/end', time: 500, data: { turn: 1 } },
  ].map(event => JSON.stringify(event)).join('\n'));
  write(150);
  assert.equal(cli('B4', '--fail-on-redline').status, 0);
  // A previously generated row has no toolWaitMs or classified outcomes.
  fs.appendFileSync(ledger, JSON.stringify({ schemaVersion: 1, scenario: 'B4', totalMs: 500, tokens: { total: 100 } }) + '\n');
  write(300);
  assert.equal(cli('B2').status, 0);
  const check = { type: 'tool/call', data: { name: 'virtuoso_check_connection' } };
  write(125, check, check, { type: 'tool/call', data: { name: 'bash', arguments: '{"command":"/bin/virtuoso -nograph"}' } },
    { type: 'tool/result', data: { message: { content: [{ type: 'text', text: 'Read-only file system' }] } } });
  const result = cli('B4', '--fail-on-redline', '--prices-json', '{"input":1}', '--price-input', '2');
  assert.equal(result.status, 1);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report.redlines, ['virtuosoNograph', 'readOnlyFileSystem', 'repeatedConnection', 'regression']);
  assert.equal(report.totalMs, 500);
  assert.equal(report.costUsd, 250 / 1e6);
  assert.equal(report.versions.dsh, readVersions().versions.dsh);
  assert.ok(report.versions.plugins['novosense-sim']);
  assert.ok(report.versions.plugins['@changfenhuang/dsh-genui']);
  assert.equal(readVersions(dir).sha, 'unknown');
  assert.equal(fs.readFileSync(ledger, 'utf8').trim().split('\n').length, 4);
});

test('protocol, rejected calls and shell exits are mutually exclusive, with no free-text FAILED matches', () => {
  const report = analyzeSessionEvents([
    { type: 'status', phase: 'turn_start', turn: 2, time: 0 },
    { type: 'tool_call', callId: 'a', tool: 'canvas_edit', time: 10 },
    { type: 'tool_call', callId: 'b', tool: 'bash', time: 15 },
    { type: 'tool_result', callId: 'b', time: 30, result: 'Traceback (most recent call last)\n[exit code: 1]' },
    { type: 'tool_result', callId: 'a', time: 40, result: '{"ok":false,"code":"ACTION_COMPILE_FAILED"}' },
    { type: 'tool_result', callId: 'a', time: 42, result: { ok: false } },
    { type: 'tool_call', callId: 'c', tool: 'bash', time: 55 },
    { type: 'tool_result', callId: 'c', time: 60, status: 'error', result: { ok: false, exit_code: 1 } },
    { type: 'tool_result', surfaceOp: 'replace', callId: 'd', isError: true, result: 'prior error' },
    { type: 'tool_result', tool: 'bash', result: { exitCode: 2 } },
    { type: 'tool_result', tool: 'bash', result: 'ERROR: harmless example\n[exit code: 0]' },
    { type: 'tool_result', tool: 'bash', result: '{"exit_code":1,"ok":false,"status":"FAILED"}' },
    { type: 'tool_result', tool: 'read', result: { ok: false, message: 'Read-only file system' } },
    { type: 'tool_result', tool: 'sim_job', result: '{"jobs":[{"status":"FAILED" ... truncated' },
    { type: 'tool_result', tool: 'sim_job', result: { log: 'ERROR: something FAILED\nTraceback' } },
    { type: 'status', phase: 'turn_end', turn: 2, time: 80 },
  ]);
  assert.equal(report.toolErrors, 1);
  assert.equal(report.businessRejections, 1);
  assert.equal(report.scriptErrors, 2);
  assert.equal(report.errors, 4);
  assert.equal(report.turns[0].errs, 4);
  assert.equal(report.turns[0].businessRejections, 1);
  assert.equal(report.simulationFailures, 0);
  assert.deepEqual(report.redlines, []);
  assert.equal(report.totalMs, 80);
  assert.equal(report.toolWaitMs, 35);
  assert.equal(report.turns[0].toolWaitMs, 35);
});

test('Maestro verification, Spectre execution, preflight rejection and cancellation use distinct receipts', () => {
  const spec = { run_id: 'm', status: 'completed', execution_outcome: 'succeeded', verification_state: 'verified_fail' };
  const report = analyzeSessionEvents([
    { type: 'tool_call', tool: 'spectre_run', callId: 'q' },
    { type: 'tool_result', callId: 'q', result: { run_id: 'q', ok: false, status: 'queued' } },
    { type: 'tool_result', tool: 'sim_job', result: { run_id: 'q', ok: false, status: 'cancelling', wait_timed_out: true } },
    { type: 'tool_result', tool: 'sim_job', result: { run_id: 'q', ok: false, status: 'cancelled', exit_code: 143 } },
    { type: 'tool_result', tool: 'spectre_batch', result: { ok: false, status: 'blocked', submitted: false, affected: 30, dispatched: 0 } },
    { type: 'tool_result', tool: 'spectre_run', result: 'run_id: s  mode: scratch  status: failed  exit: 1  elapsed: 42ms' },
    { type: 'tool_result', tool: 'maestro_run', result: JSON.stringify(spec) },
    { type: 'tool_result', tool: 'sim_job', result: { jobs: [
      spec, { run_id: 'q', status: 'cancelled' }, { run_id: 's', status: 'failed' },
      { run_id: 'a', status: 'completed', result: { execution_outcome: 'failed' } },
      { run_id: 'b', status: 'completed', verification_state: 'measure_invalid' },
      { run_id: 'c', status: 'unknown', ok: false },
    ] } },
  ]);
  assert.equal(report.toolWaitMs, null);
  assert.equal(report.errors, 1);
  assert.equal(report.businessRejections, 1);
  assert.equal(report.toolErrors, 0);
  assert.equal(report.simulationFailures, 2);
  assert.equal(report.specFailures, 1);
  assert.equal(report.cancellations, 1);
});

test('batch pages, individual receipts and summary queries count each observed outcome once across turns', () => {
  const job = result => ({ type: 'tool_result', tool: 'sim_job', result });
  const batch = { batch_id: 'batch', ok: false, failed: 30, cancelled: 23, status: 'failed' };
  const report = analyzeSessionEvents([
    { type: 'turn/start', turn: 1, time: 0 },
    job({ run_id: 'first', status: 'error' }),
    job({ ...batch, status: 'running', failed: 16, cancelled: 0, jobs: [{ run_id: 'second', status: 'error' }] }),
    { type: 'turn/end', turn: 1, time: 10 },
    { type: 'turn/start', turn: 2, time: 20 },
    job({ view: 'summary', jobs: [{ kind: 'batch', ...batch }, { kind: 'batch', batch_id: 'other', failed: 2 }] }),
    job({ ...batch, jobs: [{ run_id: 'first', status: 'error' }, { run_id: 'third', status: 'cancelled' }] }),
    job({ jobs: [{ run_id: 'third', batch_id: 'batch', status: 'cancelled' }] }),
    { type: 'turn/end', turn: 2, time: 35 },
  ]);
  assert.equal(report.errors, 0);
  assert.equal(report.simulationFailures, 32);
  assert.equal(report.cancellations, 23);
  assert.deepEqual(report.turns.map(t => [t.simulationFailures, t.cancellations]), [[16, 0], [16, 23]]);
});
