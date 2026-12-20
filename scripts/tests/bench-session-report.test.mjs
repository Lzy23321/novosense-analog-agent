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
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), zstdCompressSync(events.map(e => JSON.stringify(e)).join('\n')));
  const script = fileURLToPath(new URL('../bench-session-report.mjs', import.meta.url));
  const report = execFileSync(process.execPath, [script, dir], { encoding: 'utf8' });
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
  write(100);
  assert.equal(cli('B4', '--fail-on-redline').status, 0);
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
  assert.equal(fs.readFileSync(ledger, 'utf8').trim().split('\n').length, 3);
});
