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
  return { dir, env, index, status, search, cli };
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
  for (const option of ['--by-version', '--all-installed', '--cds-dirs', '--spectre', '--spectre-dir', '--spectre-dirs']) assert.ok(help.includes(option));
  const reject = (...args) => run(builder, args, undefined, 1).stderr;
  assert.match(reject(), /--output, --cache, and --python/);
  assert.match(reject('--unknown'), /unknown option/);
  assert.match(reject('--cds-dirs'), /requires a value/);
  assert.match(reject('--cds-dirs', '/one,/two'), /requires --all-installed/);
  assert.match(reject('--all-installed', '--cds-dir', '/one'), /conflicts/);
  assert.match(reject('--all-installed', '--cds-dirs', '/one,,/two'), /empty entry/);
  assert.match(reject('--spectre', '--cds-dir', '/one'), /conflict/);
  assert.match(reject('--spectre-dir', '/one', '--spectre-dirs', '/two'), /conflict/);
  assert.match(reject('--spectre-dirs', '/one,'), /empty entry/);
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

function buildFixture(t) {
  const context = fixture(t);
  const { dir, env } = context;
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
    assert "VB_DOC_ROOTS" not in os.environ and "VB_SKILL_ROOTS" not in os.environ
    root = Path(os.environ["CDS_INST_DIR"])
    if (root / "FAIL").exists():
        sys.exit(9)
    con = sqlite3.connect(idx / "search.sqlite")
    con.execute("CREATE VIRTUAL TABLE entries USING fts5(kind, path, lib, cell, view, title, body)")
    con.execute("INSERT INTO entries(kind, title, body) VALUES ('skill', ?, 'example')", (root.name,))
    con.commit()
    con.close()
    docs = [root / "doc", *sorted(root.glob("*/doc"))]
    roots = {"doc": list(map(str, docs)), "skill": [str(root / "doc/finder/SKILL")]}
    (idx / "manifest.json").write_text(json.dumps({"kinds": {"skill": 1}, "roots": roots}), encoding="utf-8")
elif args and args[0] == "-":
    # Simulate the Bridge doc collector on hosts without an EDA installation.
    def build(*, kinds, roots, body_limit):
        assert kinds == ["doc", "topic"] and set(roots) == {"doc"}
        assert "VB_DOC_ROOTS" not in os.environ and "VB_SKILL_ROOTS" not in os.environ
        idx = Path(os.environ["VB_INDEX_DIR"])
        rows = [(str(p), p.stem, p.read_text()[:body_limit]) for doc in roots["doc"] for p in doc.rglob("*.txt")]
        con = sqlite3.connect(idx / "search.sqlite")
        con.execute("CREATE VIRTUAL TABLE entries USING fts5(kind, path, lib, cell, view, title, body)")
        con.executemany("INSERT INTO entries(kind,path,title,body) VALUES ('doc',?,?,?)", rows)
        con.commit()
        con.close()
        man = {"kinds": {"doc": len(rows)}, "roots": {"doc": list(map(str, roots["doc"]))}}
        (idx / "manifest.json").write_text(json.dumps(man), encoding="utf-8")
    sys.modules["virtuoso_bridge.unified_search"] = sys.modules[__name__]
    replace = os.replace
    def check_replace(source, dest):
        if str(dest) == os.environ.get("FAIL_RENAME"):
            raise OSError("simulated publication failure")
        return replace(source, dest)
    os.replace = check_replace
    code = sys.stdin.read()
    sys.argv = args
    exec(compile(code, "<stdin>", "exec"), {"__name__": "__main__"})
`, { mode: 0o755 });

  const indexes = env.NOVOSENSE_CADENCE_INDEX_DIR = join(out, 'cadence-index');
  env.VB_DOC_ROOTS = env.VB_SKILL_ROOTS = join(dir, 'foreign');
  const build = (paths = [cdsA, cdsB], code = 0, extra = []) =>
    run(builder, ['--all-installed', '--cds-dirs', paths.join(','), '--output', out, '--cache', cache, '--python', fakePy, ...extra], env, code);
  const manifest = tag => JSON.parse(fs.readFileSync(join(indexes, tag, 'manifest.json')));
  const builds = () => fs.readFileSync(buildLog, 'utf8').trim().split('\n');
  return { ...context, indexes, cdsA, cdsB, cache, out, fakePy, buildLog, build, builds, manifest };
}

test('Cadence index builder publishes multi-version indexes, reuses cache, and rejects symlinked targets', t => {
  const { dir, cdsA, cdsB, cache, out, fakePy, buildLog, build } = buildFixture(t);
  build();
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

test('incremental refresh only replaces changed versions and preserves the prior generation on failure', t => {
  const { dir, indexes, cdsA, cdsB, cache, build, builds, manifest, search } = buildFixture(t);
  const fnd = join(cdsA, 'doc/finder/SKILL/a.fnd');
  fs.writeFileSync(fnd, 'first');
  build();
  const original = manifest('IC618');
  const untouched = fs.statSync(join(indexes, 'IC251/search.sqlite')).ino;
  fs.rmSync(cache, { recursive: true });
  build();
  assert.deepEqual(builds(), [cdsA, cdsB]);
  fs.writeFileSync(fnd, 'other');
  build();
  assert.notEqual(manifest('IC618').doc_fingerprint, original.doc_fingerprint);
  fs.mkdirSync(join(cdsA, 'share/doc'), { recursive: true });
  fs.writeFileSync(join(cdsA, 'share/doc/example.tgf'), 'topic');
  build();
  fs.writeFileSync(join(cdsA, 'ic_index.sdx'), '<info ReleaseID="IC618"/>');
  build();
  assert.deepEqual(builds(), [cdsA, cdsB, cdsA, cdsA, cdsA]);
  assert.equal(fs.statSync(join(indexes, 'IC251/search.sqlite')).ino, untouched);
  const current = manifest('IC618');
  fs.writeFileSync(join(cdsA, 'FAIL'), '');
  fs.writeFileSync(fnd, 'third');
  build(undefined, 1);
  assert.deepEqual(manifest('IC618'), current);
  assert.equal(search('--strict', '--ic-version', 'IC618')[0].title, 'IC618');
  const alternate = join(dir, 'alternate/IC618');
  fs.mkdirSync(join(alternate, 'doc/finder/SKILL'), { recursive: true });
  assert.match(build([alternate, cdsA], 1).stderr, /conflicting installations/);
  build([alternate]);
  assert.equal(manifest('IC618').install_root, alternate);
  fs.rmSync(indexes, { recursive: true });
  const count = builds().length;
  build([alternate]);
  assert.equal(builds().length, count);
  build([alternate], 0, ['--rebuild']);
  assert.equal(builds().length, count + 1);
});

test('failed database rename restores the old mirror and other IC versions still refresh', t => {
  const { cdsA, cdsB, indexes, env, build, manifest, status } = buildFixture(t);
  build();
  const before = manifest('IC618');
  const second = manifest('IC251');
  env.FAIL_RENAME = join(indexes, 'IC618/search.sqlite');
  const result = build([cdsA, cdsB], 1, ['--rebuild']);
  assert.match(result.stderr, /simulated publication failure/);
  assert.deepEqual(manifest('IC618'), before);
  assert.equal(status(['--strict', '--ic-version', 'IC618']).generation, before.generation);
  assert.notEqual(manifest('IC251').generation, second.generation);
  assert.deepEqual(fs.readdirSync(join(indexes, 'IC618')).sort(), ['manifest.json', 'search.sqlite']);
});

test('strict search uses instance evidence, rejects fallback and never treats directory suffixes as patches', t => {
  const { dir, env, cdsA, build, cli, search, status } = buildFixture(t);
  const alias = join(dir, 'IC618.320');
  fs.symlinkSync(cdsA, alias);
  build([alias]);
  const exact = ['--strict', '--ic-version', 'IC618.320', '--install-root', cdsA];
  assert.equal(status(exact).isr, null);
  env.CDS_INST_DIR = alias;
  for (const args of [['--strict'], ['--strict', '--ic-version', 'IC618'], ['--strict', '--ic-version', 'IC251'],
    [...exact, '--isr', '320'], ['--strict', '--ic-version', 'IC618.320', '--install-root', dir]]) {
    assert.equal(status(args, 1).available, false);
    assert.equal(run(cli, [...args, 'search', 'example', '--json'], env, 1).stdout, '');
  }
  assert.equal(search('--ic-version', 'IC618')[0].title, 'IC618');
  const exe = join(cdsA, 'tools/dfII/bin/64bit');
  fs.mkdirSync(exe, { recursive: true });
  fs.writeFileSync(join(exe, 'virtuoso'), 'sub-version  IC6.1.8-64b.500.32 \0');
  build([alias]);
  assert.equal(status(exact).sub_version, 'IC6.1.8-64b.500.32');
  assert.equal(status([...exact, '--isr', 'ISR32'], 1).available, false);
  fs.writeFileSync(join(cdsA, 'IC_README'), 'Release IC6.1.8 ISR16\nEarlier ISR15 notes');
  build([alias]);
  assert.equal(search(...exact, '--isr', 'ISR16')[0].title, 'IC618');
  assert.equal(status([...exact, '--isr', 'ISR1'], 1).available, false);
  assert.equal(status(['--strict', '--ic-version', 'IC618.320', '--install-root', alias]).install_root, cdsA);
  assert.match(run(cli, [...exact, '--ic-version', 'IC618', 'status'], env, 2).stderr, /conflicting/);
  fs.writeFileSync(join(cdsA, 'ic_index.sdx'), '<info ReleaseID="IC251"/>');
  assert.match(build([alias], 1).stderr, /conflicts/);
  assert.match(run(cli, ['--help'], env).stdout, /getVersion\(t\)/);
});

test('strict status and search reject mixed generations, stale metadata, legacy data and symlinked mirrors', t => {
  const { indexes, cdsA, build, cli, env, status, manifest, index, search } = buildFixture(t);
  build([cdsA]);
  const args = ['--strict', '--ic-version', 'IC618'];
  const mirror = join(indexes, 'IC618/manifest.json');
  const old = manifest('IC618');
  build([cdsA], 0, ['--rebuild']);
  const fresh = manifest('IC618');
  assert.notEqual(fresh.generation, old.generation);
  for (const man of [old, { ...fresh, ic_tag: 'IC251' }, { ...fresh, isr: 'invented' }]) {
    fs.writeFileSync(mirror, JSON.stringify(man));
    assert.equal(status(args, 1).available, false);
    assert.match(run(cli, [...args, 'search', 'example'], env, 1).stderr, /mixed index generation/);
  }
  fs.unlinkSync(mirror);
  assert.equal(status(args, 1).available, false);
  fs.writeFileSync(mirror + '.other', JSON.stringify(fresh));
  fs.symlinkSync(mirror + '.other', mirror);
  assert.equal(status(args, 1).available, false);
  index(indexes, 'legacy', { ic_tag: 'IC251' });
  assert.equal(status(['--strict', '--ic-version', 'IC251'], 1).available, false);
  assert.equal(search('--ic-version', 'IC251')[0].title, 'legacy');
});

test('Spectre indexes isolate versions and products, skip Finder, and refresh changed documents only', t => {
  const { dir, out, cache, env, fakePy, build, cdsA, manifest } = buildFixture(t);
  build([cdsA]);
  const ic = manifest('IC618');
  env.CDS_INST_DIR = cdsA;
  const first = join(dir, 'SPECTRE251');
  const second = join(dir, 'SPECTRE261');
  const indexes = join(out, 'spectre-index');
  const catalog = tag => JSON.parse(fs.readFileSync(join(indexes, tag, 'manifest.json')));
  const args = ['--output', out, '--cache', cache, '--python', fakePy];
  const refresh = () => run(builder, [...args, '--spectre-dirs', [first, second].join(',')], env);
  const single = [...args, '--spectre-dir', first];
  assert.match(run(builder, single, env).stdout, /skipping prebuilt index/);
  assert.equal(fs.existsSync(indexes), false);
  for (const install of [first, second]) fs.mkdirSync(join(install, 'doc'), { recursive: true });
  fs.writeFileSync(join(first, 'doc/ac.txt'), 'decade');
  fs.mkdirSync(join(second, 'share/doc'), { recursive: true });
  fs.mkdirSync(join(second, 'doc/finder/SKILL'), { recursive: true });
  const finder = join(second, 'doc/finder/SKILL/test.fnd');
  const chapter = join(second, 'share/doc/transient.txt');
  fs.writeFileSync(finder, 'finder');
  fs.writeFileSync(chapter, 'pulse '.repeat(4000) + 'maxstep');
  refresh();
  assert.deepEqual(fs.readdirSync(indexes).sort(), ['SPECTRE251', 'SPECTRE261']);
  const a = catalog('SPECTRE251');
  const b = catalog('SPECTRE261');
  assert.equal(b.spectre_tag, 'SPECTRE261');
  assert.equal(b.install_root, second);
  assert.equal(b.ic_tag, undefined);
  assert.match(b.doc_fingerprint, /^[a-f0-9]{64}$/);
  assert.ok(b.generation && b.generation !== a.generation);
  assert.deepEqual(b.source_roots, { doc: [join(second, 'doc'), join(second, 'share/doc')] });
  const db = join(indexes, 'SPECTRE261/search.sqlite');
  const snapshot = JSON.parse(run('python3.11', ['-c', `
import json, sqlite3, sys
from pathlib import Path
con = sqlite3.connect(Path(sys.argv[1]).as_uri() + "?mode=ro&immutable=1", uri=True)
man = json.loads(con.execute("SELECT value FROM index_metadata WHERE key='manifest'").fetchone()[0])
rows = con.execute("SELECT kind,path,title FROM entries WHERE entries MATCH 'maxstep OR decade OR finder'").fetchall()
print(json.dumps([man, rows]))
`, db], env).stdout);
  assert.deepEqual(snapshot, [b, [['doc', chapter, 'transient']]]);
  fs.writeFileSync(finder, 'changed finder');
  refresh();
  assert.deepEqual(catalog('SPECTRE261'), b);
  fs.writeFileSync(chapter, 'strobeperiod');
  refresh();
  assert.notEqual(catalog('SPECTRE261').doc_fingerprint, b.doc_fingerprint);
  assert.deepEqual(catalog('SPECTRE251'), a);
  fs.rmSync(join(indexes, 'SPECTRE251'), { recursive: true });
  assert.match(run(builder, single, env).stdout, /reusing cached/);
  assert.deepEqual(catalog('SPECTRE251'), a);
  assert.deepEqual(manifest('IC618'), ic);
});

test('Spectre publication rejects conflicting installations and keeps the last valid snapshot on failure', t => {
  const { dir, out, cache, env, fakePy, cdsA } = buildFixture(t);
  const root = join(dir, 'SPECTRE261');
  const alternate = join(dir, 'alternate/SPECTRE261');
  for (const path of [root, alternate]) fs.mkdirSync(join(path, 'doc'), { recursive: true });
  const args = ['--output', out, '--cache', cache, '--python', fakePy];
  const single = [...args, '--spectre-dir', root];
  assert.match(run(builder, [...args, '--spectre-dir', cdsA], env, 1).stderr, /invalid SPECTRE tag/);
  fs.mkdirSync(join(root, 'doc/finder/SKILL'), { recursive: true });
  const alias = join(dir, 'IC261');
  fs.symlinkSync(root, alias);
  assert.match(run(builder, [...args, '--cds-dir', alias], env, 1).stderr, /conflicts with installation root/);
  assert.match(run(builder, [...args, '--spectre-dirs', [root, alternate].join(',')], env, 1).stderr, /conflicting installations/);
  const doc = join(root, 'doc/reference.txt');
  fs.writeFileSync(doc, 'transient analysis');
  run(builder, single, env);
  const index = join(out, 'spectre-index/SPECTRE261');
  const before = fs.readFileSync(join(index, 'manifest.json'), 'utf8');
  const db = join(index, 'search.sqlite');
  const inode = fs.statSync(db).ino;
  env.FAIL_RENAME = db;
  assert.match(run(builder, [...single, '--rebuild'], env, 1).stderr, /simulated publication failure/);
  delete env.FAIL_RENAME;
  fs.unlinkSync(doc);
  assert.match(run(builder, single, env, 1).stderr, /no DOC entries/);
  fs.writeFileSync(join(root, 'ic_index.sdx'), '<info ReleaseID="SPECTRE251"/>');
  assert.match(run(builder, single, env, 1).stderr, /conflicts with ic_index/);
  assert.equal(fs.readFileSync(join(index, 'manifest.json'), 'utf8'), before);
  assert.equal(fs.statSync(db).ino, inode);
  assert.deepEqual(fs.readdirSync(index).sort(), ['manifest.json', 'search.sqlite']);
});
