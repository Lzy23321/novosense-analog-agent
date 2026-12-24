import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'vitest'

const adapter = fileURLToPath(new URL('../templates/maestro_policy.py', import.meta.url))

// Isolate the Bridge transport. Keep the production snapshot decoder, change planning,
// SKILL generation, private backup file, and readback checks in every test.
const fixture = String.raw`
import json, runpy, sys, tempfile
from pathlib import Path
from types import SimpleNamespace
sys.modules["virtuoso_bridge.virtuoso.skill_output"] = SimpleNamespace(
    parse_sexpr=json.loads, is_single_complete_skill_list=lambda raw: raw.startswith("[") and raw.endswith("]"))
def load():
    return SimpleNamespace(**runpy.run_path(sys.argv[1]))
m = load()
tmp = tempfile.TemporaryDirectory()
root = Path(tmp.name)
backup = root / "maestro-policy.json"
design = ["lib", "cell", "maestro"]
target = dict(execution="cluster", policy='site"Q\\A', queue="q", max_jobs=8, cpu_per_job=4, threads=4)
req = dict(root=str(root), pid=123, run_id="r1", session="S", design=design, target=target)
def state(cluster=False):
    rows = []
    for test in [None, "inherited", "own"]:
        for kind in ["simulation", "netlisting"]:
            jobs = "8" if cluster else "2"
            values = [target["policy"], "q", "LBS", jobs, "4"] if cluster else [None,None,"Local",jobs,None]
            dpl = {k:v for k,v in zip(m._FIELDS, values) if v is not None}
            dpl["defaultmemoryvalue"] = "4096" if cluster else "1000"
            if cluster:
                dpl.update(sgeparallelenv="smp", jobsubmitcommand="ADE default")
            else:
                dpl.update(runtimeout="300", oldOption="keep")
            rows.append([test, kind, True if test=="own" else None, [list(x) for x in dpl.items()]])
    options = [[test, "/net/"+test, mode, "Manual" if cluster else "Auto", "4" if cluster else ""]
               for test,mode in [("inherited","APS"),("own","Spectre X")]]
    return [design, "LSCS", "/results", ["inherited", "own"], ["tt"], [None], rows, options]

def receipts(current, *written):
    return [current, list(written) if written else [row[3] for row in state(True)[-2] if row[0]!="inherited"]]

def change(raw, **updates):
    values = dict(raw[-2][0][3])
    values.update(updates)
    raw[-2][0][3] = [list(x) for x in values.items()]
    return raw

class Client:
    def __init__(self, *states):
        self.states = list(states)
        self.calls = []
    def execute_skill(self, source, *, timeout, retry_connect):
        assert 0 < timeout <= 20 and not retry_connect and source.isascii()
        assert "ipcGetPid()==123" in source and "member(nsSession maeGetSessions())" in source
        assert "errset(axlIsSessionReadOnly(nsSession) nil)" in source
        assert not any(x in source for x in ("maeSave", "load(", "evalstring(", "maeRunSimulation"))
        if "maeSetJobPolicy(" in source or "asiSetHighPerformanceOptionVal(" in source:
            assert backup.stat().st_mode & 0o777 == 0o600
            assert json.loads(backup.read_bytes())["identity"]["run_id"] == "r1"
            assert "unless(equal(nsState " in source
        self.calls.append(source)
        if "remprop('nsMaestroPolicyReadback" in source:
            raw = state()
        else:
            raw = self.states.pop(0)
        if "get('nsMaestroPolicyReadback" in source:
            assert len(raw) == 2 and len(raw[1]) == source.count("get('nsMaestroPolicyReadback")
        if isinstance(raw, Exception): raise raw
        reply = ["rejected", "Snapshot changed"] if raw == "conflict" else ["ok", "123", "S", raw]
        return SimpleNamespace(output=json.dumps(reply), status="success", errors=[])

def fails(fn):
    try: fn()
    except (ValueError, RuntimeError, FileExistsError): return
    raise AssertionError("operation unexpectedly succeeded")
req["before"] = m.snapshot(Client(state()), req)
`

function check(body: string) {
  execFileSync('python3.11', ['-I', '-B', '-c', fixture + body + '\ntmp.cleanup()\n', adapter], {
    timeout: 5000, encoding: 'utf8',
  })
}

describe('Maestro policy adapter', () => {
  it('reads enabled tests, corners and both effective policies without creating netlist directories', () => {
    check(String.raw`
c = Client(state())
s = m.snapshot(c, req)
assert s["design"] == design and s["tests"] == ["inherited","own"] and s["corners"] == ["tt"]
assert s["threads"] == {"own": None, "inherited": None}
assert len(s["policies"]) == 6 and s["policies"][2]["inherited"]
assert all(p["cpuPerJob"] == 1 and p["name"] == p["queue"] == "" for p in s["policies"])
assert s["netlist_dirs"] == ["/net/inherited", "/net/own"] and s["results_dir"] == "/results"
source, = c.calls
assert source.count("?enabled t") == 2 and "maeSet" not in source and "asiSet" not in source
assert "axlGetResultsLocation(axlGetMainSetupDB(nsSession))" in source
assert "asiGetResultsNetlistDir" in source and "asiGetNetlistDir(" not in source
assert 'errset(envGetVal("adexl.results" "useLocalPsfDir") nil)' in source and "envSetVal" not in source
assert s["use_local_psf_dir"] is False
for probe, expected in [([True],True), (None,None), (["nil"],None), ([None,None],None)]:
    other = state()
    other[5] = probe
    assert m.snapshot(Client(other), req)["use_local_psf_dir"] is expected
missing = state()
missing[-1][1][1] = None
assert m.snapshot(Client(missing), req)["netlist_dirs"] == []
fails(lambda: m.snapshot(Client(state()), dict(req, pid=True)))
fails(lambda: m.snapshot(Client(state()), dict(req, session="S\n")))
fails(lambda: m.snapshot(Client(state()), dict(req, design=["lib","other","maestro"])))
`)
  })

  it('reuses matching settings, rejects stale snapshots and refuses unsafe strings before writing', () => {
    check(String.raw`
c = Client(state(True))
same = dict(req, before=m.snapshot(Client(state(True)), req))
assert m.apply_policy(c, same) == same["before"] and len(c.calls) == 1
fails(lambda: m.apply_policy(Client(state(True)), req))
fails(lambda: m.apply_policy(Client(state()), dict(req, target=dict(target, queue="bad\r"))))
fails(lambda: m.apply_policy(Client(state()), dict(req, target=dict(target, policy="中文"))))
assert not backup.exists()
`)
  })

  it('switches to named LBS on DPL copies, retains inheritance, and restores across processes', () => {
    check(String.raw`
c = Client(state(), state(), receipts(state(True)))
s = m.apply_policy(c, req)
assert s["threads"] == {"inherited":4,"own":4} and all(p["method"]=="LBS" for p in s["policies"])
src = c.calls[1]
assert "maeGetJobPolicyByName("+json.dumps(target["policy"]) in src
assert src.count("(") == src.count(")")
assert "Named policy in use outside this run" in src and "foreach(nsOther maeGetSessions()" in src
assert src.count("copy(nsSite)") == src.count("maeSetJobPolicy(") == 4
assert "copy(maeGetJobPolicy(" not in src and "nsPolicy->jobqueue=" not in src
assert src.index('equal(nsSite->jobqueue "q")') < src.index('maeSetJobPolicy(')
assert src.count("forall(nsKey nsPolicy->?") == 4 and src.count("putprop('nsMaestroPolicyReadback") == 4
assert '"oldOption"' in src and "nsPolicy->defaultcpuvalue=" in src
assert "oldOption" not in json.dumps(req["before"])
assert src.count('nsPolicy->maxjobs="8"') == 4
assert '?testName "inherited"' not in src and '?testName "own"' in src
assert "nsPolicy->maxjobs=" in src and "nsPolicy->runtimeout=" not in src
assert "asiSetHighPerformanceOptionVal(nsAsi 'spectreXNumThreads \"4\")" in src
assert "asiSetHighPerformanceOptionVal(nsAsi 'numThreads \"4\")" in src
fails(lambda: m.apply_policy(Client(state()), req))
c = Client(receipts(state(True)), state(True), state())
assert json.loads(backup.read_text())["state"] == state()
assert load().restore_policy(c, {k:v for k,v in req.items() if k not in ("before","target")}) == {"restored": True}
assert "maeGetJobPolicyByName" not in c.calls[1]
assert 'list("defaultmemoryvalue" "1000")' in c.calls[1] and 'list("oldOption" "keep")' in c.calls[1]
assert 'stringToSymbol(car(pair))' in c.calls[1] and "remprop('nsMaestroPolicyReadback" in c.calls[-1]
assert m.restore_policy(Client(receipts(state(),None,None,None,None)), req)["restored"]
`)
  })

  it('rejects unsupported DPLs, changes outside the summary and ambiguous shared names before writing', () => {
    check(String.raw`
for raw in [change(state(), oldOption=None), change(state(), oldOption="changed"),
            change(state(), **{'key) bad()':"x"}), change(state(), name=target["policy"])]:
    c = Client(raw)
    before = req["before"] if dict(raw[-2][0][3]).get("name") is None else m.snapshot(Client(raw), req)
    fails(lambda: m.apply_policy(c, dict(req, before=before)))
    assert len(c.calls)==1 and not backup.exists()
`)
  })

  it('uses the site DPL when changing queues and detects drift in site-only properties', () => {
    check(String.raw`
old = state(True)
for row in old[-2]:
    row[3] = [[key, {"name":"previous", "jobqueue":"old", "sgeparallelenv":"obsolete"}.get(key, value)]
              for key,value in row[3]]
c = Client(old, old, receipts(change(state(True), sgeparallelenv="drift")))
fails(lambda: m.apply_policy(c, dict(req, before=m.snapshot(Client(old), req))))
assert c.calls[1].count("copy(nsSite)") == 4 and len(c.calls) == 3
assert "nsPolicy->jobqueue=" not in c.calls[1]
c = Client(receipts(state(True)),state(True),old)
assert load().restore_policy(c, req)["restored"]
assert 'list("sgeparallelenv" "obsolete")' in c.calls[1]
`)
  })

  it('does not claim a switch without its CIW readback', () => {
    check(String.raw`
original = state()
original[-1] = state(True)[-1]
m.apply_policy(Client(original, original, receipts(state(True))),
               dict(req, before=m.snapshot(Client(original), req)))
c = Client(receipts(state(True), None, None, None, None))
assert not load().restore_policy(c, req)["restored"] and len(c.calls) == 1
selected = change(state(True), name="user", jobqueue="newQueue")
c = Client(receipts(selected),selected,change(original, name="user", jobqueue="newQueue"))
assert not load().restore_policy(c, req)["restored"]
assert c.calls[1].count("maeSetJobPolicy(") == 3
`)
  })

  it('restores five-field backups written before versioning and the storage probe', () => {
    check(String.raw`
old, applied = state(), state(True)
old.pop(5)
for row in old[-2]:
    row[3] = [dict(row[3]).get(key) for key in m._FIELDS]
for row in applied[-2]:
    if row[1]=="netlisting":
        row[3] = [[k,"2" if k=="maxjobs" else v] for k,v in row[3]]
with backup.open("x") as f:
    json.dump(dict(identity=m._identity(req), state=old, target=target), f)
backup.chmod(0o600)
c = Client(applied,applied,state())
assert load().restore_policy(c, req)["restored"]
assert "remprop(nsPolicy 'jobqueue)" in c.calls[1] and "maeGetJobPolicyByName" not in c.calls[1]
`)
  })

  it('switches back to Local without writing implicit threads and fails on readback drift', () => {
    check(String.raw`
c = Client(state(True), state(True), receipts(state(True)))
local = dict(execution="local", max_jobs=2, cpu_per_job=1)
fails(lambda: m.apply_policy(c, dict(req, target=local, before=m.snapshot(Client(state(True)), req))))
assert 'nsPolicy->distributionmethod="Local"' in c.calls[1]
assert "asiSetHighPerformanceOptionVal(" not in c.calls[1] and backup.is_file()
`)
  })

  it('never undoes a competing edit when CIW rejects the compare-and-set', () => {
    check(String.raw`
fails(lambda: m.apply_policy(Client(state(), "conflict"), req))
c = Client(state(True))
assert m.restore_policy(c, req)["restored"] and not c.calls
`)
  })

  it('recovers a partial write after timeout and preserves concurrent edits', () => {
    check(String.raw`
try: m.apply_policy(Client(state(), TimeoutError()), req)
except TimeoutError: pass
else: raise AssertionError("timeout swallowed")
partial = state()
partial[-2][0][3] = state(True)[-2][0][3]
change(partial, maxjobs="7", defaultmemoryvalue="3000", custom="user")
partial[-1][1][3] = "Manual"
after = change(state(), maxjobs="7", defaultmemoryvalue="3000", custom="user")
c = Client(receipts(partial, state(True)[-2][0][3], None, None, None), partial, after)
answer = load().restore_policy(c, req)
assert not answer["restored"] and answer["reason"] and len(c.calls)==4
assert "maeSetJobPolicy(" not in c.calls[1]
assert c.calls[1].count("asiSetHighPerformanceOptionVal(") == 1
`)
  })

  it('does not restore local limits into a newly selected policy with coincidentally equal resources', () => {
    check(String.raw`
local = dict(execution="local", max_jobs=4, cpu_per_job=1)
old = state()
applied = state()
for row in applied[-2]:
    if row[1]=="simulation":
        row[3] = [[k,"4" if k=="maxjobs" else v] for k,v in row[3]]
m.apply_policy(Client(old, old, applied), dict(req, target=local))
current = change(applied, name="User Selection")
c = Client(current, current, change(state(), name="User Selection", maxjobs="4"))
assert not m.restore_policy(c, req)["restored"]
assert c.calls[1].count("maeSetJobPolicy(") == 1
assert '?testName "own"' in c.calls[1]
`)
  })

  it('binds recovery to this run, quotes data from disk and refuses symlink backups', () => {
    check(String.raw`
m.apply_policy(Client(state(), state(), receipts(state(True))), req)
c = Client()
assert not m.restore_policy(c, dict(req, run_id="other"))["restored"] and not c.calls
record = json.loads(backup.read_text())
payload = 'x") dangerousCall() ;'
change(record["state"], oldOption=payload)
backup.write_text(json.dumps(record))
after = change(state(), oldOption=payload)
c = Client(receipts(state(True)),state(True),after)
assert m.restore_policy(c, req)["restored"]
assert json.dumps(payload) in c.calls[1] and payload not in c.calls[1]
backup.rename(root / "other")
backup.symlink_to(root / "other")
assert not m.restore_policy(Client(), req)["restored"]
`)
  })
})
