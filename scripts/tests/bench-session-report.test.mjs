import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { zstdCompressSync } from 'node:zlib';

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
