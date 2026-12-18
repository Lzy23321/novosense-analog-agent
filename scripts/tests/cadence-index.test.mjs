import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const builder = join(import.meta.dirname, '../build-cadence-index.sh');
const runtime = fs.readFileSync(join(import.meta.dirname, '../build-python-runtime.sh'), 'utf8');
const wrapper = runtime.match(/cat > "\$py_dir\/bin\/ns-cadence-search" <<'SH'\n([\s\S]*?)\nSH\n/)[1];

function run(command, args, env, status = 0) {
  const result = spawnSync(command, args, { env, encoding: 'utf8', timeout: 10_000 });
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stderr || result.stdout);
  return result;
}

function fixture(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'ns cadence-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { HOME: dir, LANG: 'C.UTF-8', PATH: '/usr/bin:/bin' };
  const cli = join(dir, 'ns-cadence-search');
  fs.writeFileSync(cli, wrapper, { mode: 0o700 });
  fs.symlinkSync(run('python3.11', ['-c', 'import sys; print(sys.executable)'], env).stdout.trim(), join(dir, 'python3'));
  const index = (root, title, metadata = {}) => {
    fs.mkdirSync(root, { recursive: true });
    const file = join(root, 'search.sqlite');
    run('python3.11', ['-c', `
import sqlite3, sys
with sqlite3.connect(sys.argv[1]) as con:
    con.execute("CREATE VIRTUAL TABLE entries USING fts5(kind, path, lib, cell, view, title, body)")
    con.execute("INSERT INTO entries(kind, path, title, body) VALUES ('skill', 'demo.fnd', ?, 'example')", (sys.argv[2],))
`, file, title], env);
    fs.chmodSync(file, 0o444);
    fs.writeFileSync(join(root, 'manifest.json'), JSON.stringify({ kinds: { skill: 1 }, built_at: 'today', ...metadata }));
  };
  const status = (args = [], code = 0) => JSON.parse(run(cli, [...args, 'status'], env, code).stdout);
  const search = (...args) => JSON.parse(run(cli, [...args, 'search', 'example', '--json'], env).stdout);
  return { dir, env, index, status, search };
}

test('single-file indexes retain read-only search and status metadata even when the active IC differs', t => {
  const { dir, env, index, status, search } = fixture(t);
  const root = join(dir, 'legacy #1?');
  env.NOVOSENSE_CADENCE_INDEX_DIR = root;
  env.CDS_INST_DIR = '/apps/Cadence/IC251';
  index(root, 'legacy', { ic_tag: 'IC618' });
  const db = join(root, 'search.sqlite');
  const before = fs.statSync(db);
  assert.deepEqual(status(), {
    available: true, index_dir: root, db, size_bytes: before.size,
    detected_ic: 'IC251', selected_version: 'IC618', available_versions: [],
    built_at: 'today', counts: { skill: 1 },
  });
  assert.equal(search()[0].title, 'legacy');
  assert.equal(fs.statSync(db).mtimeMs, before.mtimeMs);
  assert.deepEqual(fs.readdirSync(root).sort(), ['manifest.json', 'search.sqlite']);
});

test('legacy manifest source paths identify a single release but never guess between mixed releases', t => {
  const { dir, env, index, status } = fixture(t);
  const root = env.VB_INDEX_DIR = join(dir, 'legacy');
  const roots = { skill: ['/eda/cadence/IC261/doc/finder/SKILL'], doc: ['/eda/cadence/IC261/doc'] };
  index(root, 'legacy', { roots });
  assert.equal(status().selected_version, 'IC261');
  roots.doc.push('/apps/Cadence/IC231/doc');
  fs.writeFileSync(join(root, 'manifest.json'), JSON.stringify({ roots }));
  assert.equal(status().selected_version, null);
});

test('CDS_INST_DIR selects an IC version, CLI overrides it and --index-dir confines lookup', t => {
  const { dir, env, index, status, search } = fixture(t);
  const root = join(dir, 'indexes');
  env.CDS_INST_DIR = '/apps/Cadence/IC231';
  env.VB_INDEX_DIR = root;
  for (const version of ['IC618', 'IC231']) index(join(root, version), version);
  assert.equal(search()[0].title, 'IC231');
  const auto = status();
  assert.equal(auto.detected_ic, 'IC231');
  assert.equal(auto.selected_version, 'IC231');
  assert.deepEqual(auto.available_versions, ['IC618', 'IC231']);
  assert.equal(search('--ic-version', 'IC618')[0].title, 'IC618');
  assert.equal(status(['--ic-version', 'IC618']).detected_ic, 'IC618');
  const missing = join(dir, 'missing');
  const unavailable = status(['--index-dir', missing], 1);
  assert.equal(unavailable.available, false);
  assert.equal(unavailable.index_dir, missing);
  assert.deepEqual(unavailable.available_versions, []);
  assert.equal(fs.existsSync(missing), false);
});

test('version matches precede direct files across roots, with ordered precedence and sorted fallback', t => {
  const { dir, env, index, status, search } = fixture(t);
  env.NOVOSENSE_CADENCE_INDEX_DIR = join(dir, 'direct');
  env.VB_INDEX_DIR = join(dir, 'vb');
  env.NOVOSENSE_SHARED_DIR = join(dir, 'shared');
  env.NOVOSENSE_BASE_DIR = join(dir, 'base');
  index(env.NOVOSENSE_CADENCE_INDEX_DIR, 'direct');
  const shared = join(env.NOVOSENSE_SHARED_DIR, 'cadence-index');
  const base = join(env.NOVOSENSE_BASE_DIR, 'cadence-index');
  index(join(shared, 'IC251'), 'shared');
  index(join(base, 'IC231'), 'base');
  index(join(base, 'IC251'), 'base');
  assert.equal(search('--ic-version', 'IC251')[0].title, 'shared');
  assert.equal(search('--ic-version', 'IC231')[0].title, 'base');
  index(join(env.VB_INDEX_DIR, 'IC251'), 'vb');
  assert.equal(search('--ic-version', 'IC251')[0].title, 'vb');
  assert.equal(search()[0].title, 'direct');
  assert.deepEqual(status().available_versions, ['IC231', 'IC251']);
  const fallback = status(['--index-dir', base]);
  assert.equal(fallback.detected_ic, null);
  assert.equal(fallback.selected_version, 'IC251');
});

test('resolved virtuoso path and unambiguous IC release prefixes work in both directions', t => {
  const { dir, env, index, status, search } = fixture(t);
  const bin = join(dir, 'IC618.320/tools/bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(join(bin, 'virtuoso'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  fs.symlinkSync(join(bin, 'virtuoso'), join(dir, 'virtuoso'));
  env.PATH = dir + ':' + env.PATH;
  const root = env.NOVOSENSE_CADENCE_INDEX_DIR = join(dir, 'indexes');
  index(root, 'direct');
  index(join(root, 'IC618'), 'short');
  assert.equal(status().detected_ic, 'IC618.320');
  assert.equal(search()[0].title, 'short');
  env.CDS_INST_DIR = '/apps/Cadence/IC231';
  index(join(root, 'IC231.100'), 'one');
  assert.equal(search()[0].title, 'one');
  index(join(root, 'IC231.200'), 'two');
  assert.equal(search()[0].title, 'direct');
  assert.equal(search('--ic-version', 'IC231.200')[0].title, 'two');
});

test('Cadence index builder validates syntax, help, required options and conflicting inputs', () => {
  run('bash', ['-n', builder]);
  const help = run(builder, ['--help']).stdout;
  for (const option of ['--by-version', '--all-installed', '--cds-dirs']) assert.ok(help.includes(option));
  const reject = (...args) => run(builder, args, undefined, 1).stderr;
  assert.match(reject(), /--output, --cache, and --python/);
  assert.match(reject('--unknown'), /unknown option/);
  assert.match(reject('--cds-dirs'), /requires a value/);
  assert.match(reject('--cds-dirs', '/one,/two'), /requires --all-installed/);
  assert.match(reject('--all-installed', '--cds-dir', '/one'), /conflicts/);
  assert.match(reject('--all-installed', '--cds-dirs', '/one,,/two'), /empty entry/);
});

test('fallback IC version ordering treats IC51 < IC618 < IC231 < IC251 and respects root precedence & exact matches', t => {
  const { dir, env, index, status, search } = fixture(t);
  const root = join(dir, 'multi');
  index(join(root, 'IC51'), 'v51');
  index(join(root, 'IC618'), 'v618');
  index(join(root, 'IC231'), 'v231');
  index(join(root, 'IC251'), 'v251');
  const st = status(['--index-dir', root]);
  assert.deepEqual(st.available_versions, ['IC51', 'IC618', 'IC231', 'IC251']);
  assert.equal(st.selected_version, 'IC251');

  // Shared multi-version index beats lower-priority bundled legacy DB when no IC is detected,
  // and exact match in lower-priority root beats prefix match in higher-priority root.
  const shared = join(dir, 'shared-root');
  const base = join(dir, 'base-root');
  index(join(shared, 'cadence-index', 'IC618'), 'shared-prefix');
  index(join(shared, 'cadence-index', 'IC251'), 'shared-newest');
  index(join(base, 'cadence-index'), 'base-legacy');
  index(join(base, 'cadence-index', 'IC618.320'), 'base-exact');
  env.NOVOSENSE_SHARED_DIR = shared;
  env.NOVOSENSE_BASE_DIR = base;
  assert.equal(search()[0].title, 'shared-newest', 'shared multi-version root must beat lower-priority bundled legacy DB');
  assert.equal(search('--ic-version', 'IC618.320')[0].title, 'base-exact', 'exact match across roots must beat earlier prefix match');

  // Symlinked version dir escaping root must be ignored
  const outside = join(dir, 'outside-db');
  index(outside, 'escaped');
  fs.symlinkSync(outside, join(root, 'IC299'));
  const stSym = status(['--index-dir', root]);
  assert.equal(stSym.available_versions.includes('IC299'), false, 'symlinked version directory must be ignored');
});

test('Cadence index builder publishes multi-version indexes, reuses cache, and rejects symlinked targets', t => {
  const { dir } = fixture(t);
  const cdsA = join(dir, 'cadence/IC618');
  const cdsB = join(dir, 'cadence/IC251');
  fs.mkdirSync(join(cdsA, 'doc/finder/SKILL'), { recursive: true });
  fs.mkdirSync(join(cdsB, 'doc/finder/SKILL'), { recursive: true });
  const cache = join(dir, 'cache');
  const out = join(dir, 'out');
  const fakePy = join(dir, 'fake-python');
  const buildLog = join(dir, 'builds.log');
  fs.writeFileSync(fakePy, `#!/usr/bin/env python3.11
import json, os, sqlite3, sys
from pathlib import Path
args = sys.argv[1:]
while args and args[0] in ("-I", "-B"):
    args.pop(0)
if args[:1] == ["-c"]:
    sys.exit(0)
elif args[:2] == ["-m", "virtuoso_bridge.unified_search"]:
    idx = Path(os.environ["VB_INDEX_DIR"])
    with open(${JSON.stringify(buildLog)}, "a", encoding="utf-8") as fh:
        fh.write(os.environ["CDS_INST_DIR"] + "\\n")
    con = sqlite3.connect(idx / "search.sqlite")
    con.execute("CREATE TABLE items(id INTEGER PRIMARY KEY)")
    con.commit()
    con.close()
    (idx / "manifest.json").write_text(json.dumps({"counts": {"skill": 1, "topic": 1}}), encoding="utf-8")
elif args and args[0] == "-":
    code = sys.stdin.read()
    sys.argv = args
    exec(compile(code, "<stdin>", "exec"), {"__name__": "__main__"})
`, { mode: 0o755 });

  run(builder, ['--all-installed', '--by-version', '--cds-dirs', `${cdsA},${cdsB}`, '--output', out, '--cache', cache, '--python', fakePy]);
  assert.equal(fs.existsSync(join(out, 'cadence-index/IC618/search.sqlite')), true);
  assert.equal(fs.existsSync(join(out, 'cadence-index/IC251/search.sqlite')), true);
  const man = JSON.parse(fs.readFileSync(join(out, 'cadence-index/IC251/manifest.json'), 'utf8'));
  assert.equal(man.ic_tag, 'IC251');
  assert.equal(fs.readFileSync(buildLog, 'utf8').trim().split('\n').length, 2);

  // Second run reuses cache without invoking builder again
  run(builder, ['--all-installed', '--by-version', '--cds-dirs', `${cdsA},${cdsB}`, '--output', out, '--cache', cache, '--python', fakePy]);
  assert.equal(fs.readFileSync(buildLog, 'utf8').trim().split('\n').length, 2);

  // Symlinked output directory is rejected
  const realOut = join(dir, 'real-out');
  const linkOut = join(dir, 'link-out');
  fs.mkdirSync(realOut, { recursive: true });
  fs.symlinkSync(realOut, linkOut);
  const bad = run(builder, ['--all-installed', '--by-version', '--cds-dirs', cdsA, '--output', `${linkOut}/`, '--cache', cache, '--python', fakePy], undefined, 1);
  assert.match(bad.stderr, /refusing symlinked path/);

  // Symlinked cache database file is also rejected
  const symCache = join(dir, 'sym-cache');
  fs.mkdirSync(join(symCache, 'cadence-index-IC618'), { recursive: true });
  fs.symlinkSync(join(out, 'cadence-index/IC618/search.sqlite'), join(symCache, 'cadence-index-IC618/search.sqlite'));
  const badCache = run(builder, ['--all-installed', '--by-version', '--cds-dirs', cdsA, '--output', out, '--cache', symCache, '--python', fakePy], undefined, 1);
  assert.match(badCache.stderr, /refusing symlinked cache file/);
});
