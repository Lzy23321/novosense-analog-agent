import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'vitest'

const adapter = fileURLToPath(new URL('../templates/maestro_results.py', import.meta.url))

// Match Maestro's physical point / Test / psf layout. A design point can
// correspond to several physical point directories, one per enabled corner.
const fixture = String.raw`
import json, re, runpy, sys, tempfile
from pathlib import Path
from types import SimpleNamespace

collect = runpy.run_path(sys.argv[1])["collect"]
tmp = tempfile.TemporaryDirectory()
root = Path(tmp.name)
base = root / "results" / "maestro"
history = "Interactive.7"
req = dict(history=history, tests=["A"], corners=["Nominal"], root=str(root),
           results_dir=str(base), run_id="run", session="S", pid=123,
           design=["lib", "cell", "maestro"])

def point(index=1, test="A", corner="nom", design=1, errors=0, hist=history):
    psf = base / hist / str(index) / test / "psf"
    psf.mkdir(parents=True)
    (psf / "runObjFile").write_text(
        f'HEADER\n"#maeTestName" "{test}"\n"#maeHistoryName" "{hist}"\n'
        f'"#maeCorner" "{corner}"\n "#maeDesignPoint" {design}\nTYPE\nEND\n')
    (psf / "spectre.out").write_text(f"spectre completes with {errors} errors, 1 warning, and 3 notices.\n")
    (psf / ".simDone").touch()
    (psf / "logFile").write_text('"ac-ac" "analysisInst" (\n"ac"\n"ac.ac"\n"PSF"\n)\nEND\n')
    (psf / "ac.ac").write_bytes(b"psf")
    return psf

header = "Point,Test,Output,Nominal,Spec,Weight,Pass/Fail\n"
class Client:
    def __init__(self, hits, text="", count=None, seed=None):
        self.payload = [history, hits, count, seed, int(bool(text))]
        self.text = text
    def execute_skill(self, code, *, timeout, retry_connect):
        assert 0 < timeout <= 20 and not retry_connect
        assert 'ipcGetPid()==123' in code and 'maeCheckSimStatus("S" "Interactive.7")' in code
        assert 'maeGetMonteCarloOptions(?session "S" ?history "Interactive.7")' in code
        assert 'maeExportOutputView(?session "S" ?historyName "Interactive.7"' in code
        assert '?view "Detail"' in code and '?testName' not in code
        assert not any(x in code for x in ("maeOpenResults", "maeGetOverall", "asiGetCurrent", "getDirFiles"))
        assert code.count("(") == code.count(")")
        status = Path(re.search(r'"([^"]+/status.json)"', code)[1])
        assert status.parent.parent == root
        name, hits, count, seed, exported = self.payload
        status.write_text(json.dumps([[name,count,seed,1,exported], *hits]))
        if self.text:
            status.with_name("detail.csv").write_text(self.text)
        return SimpleNamespace(ok=True, errors=[], output="t")
`

function check(scenario: string) {
  execFileSync('python3.11', ['-I', '-B', '-c', fixture + scenario, adapter], { timeout: 5000 })
}

describe('Maestro exact-History result evidence', () => {
  it('checks every Test and PVT corner independently after CIW exit', () => {
    check(String.raw`
req.update(tests=["A","B"], corners=["Nominal","hot"])
for test in req["tests"]:
    point(1,test)
point(2,"A","hot")
partial = collect(None, req)
assert partial["execution_outcome"] == "unknown" and partial["progress"]["missing"] == 1
point(2,"B","hot")
out = collect(None, req)
assert out["execution_outcome"] == "succeeded" and out["verification_state"] == "unverified", out
assert out["progress"]["completed"] == 4
point(3,"A","hot")
assert collect(None, req)["execution_outcome"] == "unknown"
`)
  })

  it('rejects missing or ambiguous identity and never falls through to another History', () => {
    check(String.raw`
point(hist="Interactive.8")
for hist in [history, "", "nil", "../maestro/Interactive.8", ".."]:
    assert collect(None, dict(req,history=hist))["execution_outcome"] == "unknown"
(base / history).symlink_to(base / "Interactive.8")
assert collect(None, req)["execution_outcome"] == "unknown"
(base / history).unlink()
psf = point()
obj = psf / "runObjFile"
obj.write_text(obj.read_text().replace(history, "Interactive.8"))
assert collect(None, req)["execution_outcome"] == "unknown"
`)
  })

  it('distinguishes nonempty data, missing PSF, incomplete logs and simulator errors', () => {
    check(String.raw`
psf = point()
(psf/"ac.ac").write_bytes(b"")
(psf/"unused.dc").write_bytes(b"unrelated")
out = collect(None, req)
assert out["execution_outcome"] == "unknown" and out["progress"]["missing_waveform"] == 1
(psf/"ac.ac").unlink()
(psf/"ac.ac").symlink_to(psf/"unused.dc")
assert collect(None, req)["execution_outcome"] == "unknown"
(psf/"spectre.out").write_text("spectre completes with 0 errors.\nRunning...\n")
assert collect(None, req)["progress"]["unknown"] == 1
(psf/"spectre.out").write_text("spectre completes with 1 error, 1 warning.\n")
assert collect(None, req)["execution_outcome"] == "failed"
`)
  })

  it('separates simulation status from repeated output names and CSV verdicts', () => {
    check(String.raw`
req.update(tests=["A","B"])
point()
point(test="B")
hits = [["A","nom","PASS"],["B","Nominal","PASS"]]
text = header + '1,A,"gain,ac",2.1,>2,,PASS\n1,B,"gain,ac",1.3,>2,,FAIL\n'
result = collect(Client(hits,text), req)
assert result["execution_outcome"] == "succeeded" and result["verification_state"] == "verified_fail", result
assert [p["verification_state"] for p in result["points"]] == ["verified_pass","verified_fail"]
assert collect(Client(hits,text.replace("1.3","NaN")), req)["verification_state"] == "measure_invalid"
assert collect(Client(hits,text.split("1,B")[0]), req)["verification_state"] == "measure_invalid"
mixed = collect(Client(hits, text.split("1,B")[0]+"1,B,wave,,,,\n"), req)
assert [p["verification_state"] for p in mixed["points"]] == ["verified_pass","unverified"], mixed
assert mixed["verification_state"] == "unverified"
assert collect(Client(hits[:1],text),req)["execution_outcome"] == "unknown"
hits[1][-1] = "FAIL"
assert collect(Client(hits,text),req)["execution_outcome"] == "failed"
`)
  })

  it('requires numeric, specified, unambiguous measurements for a verified pass', () => {
    check(String.raw`
point()
hits = [["A","Nominal","PASS"]]
csv = header[6:] + "A,delay,10.5n,<12n,,Passed\n"
for data, state in [(csv, "verified_pass"), (csv.replace("10.5n","Error"),"measure_invalid"),
                    (csv.replace("<12n",""),"unverified"), ("","unverified"),
                    (csv+csv,"measure_invalid")]:
    result = collect(Client(hits,data), req)
    assert result["verification_state"] == state, result
`)
  })

  it('rejects holes even when a sweep has the expected number of directories', () => {
    check(String.raw`
point()
point(2,design=3)
assert collect(None,dict(req,expected_points=2))["execution_outcome"] == "unknown"
`)
  })

  it('checks the exact MC seed including zero, count and unique points and bounds the preview', () => {
    check(String.raw`
req.update(expected_points=24,expected_seed=0)
hits = [["A","Nominal","PASS"]]*24
for i in range(1,25): point(i,design=i)
assert collect(None,req)["execution_outcome"] == "unknown"
for count, seed in [(23,0),(24,1),(24,None)]:
    assert collect(Client(hits,count=count,seed=seed),req)["execution_outcome"] == "unknown"
out = collect(Client(hits,count=24,seed=0),req)
assert out["execution_outcome"] == "succeeded" and out["truncated"] and len(out["points"]) < 24, out
detail = root / out["detail_file"]
assert detail.stat().st_mode & 0o777 == 0o600
assert len(json.loads(detail.read_bytes())["points"]) == 24
obj = base/history/"24"/"A"/"psf"/"runObjFile"
obj.write_text(obj.read_text().replace('Point" 24','Point" 23'))
assert collect(Client(hits,count=24,seed=0),req)["execution_outcome"] == "unknown"
`)
  })
})

it('binds aggregate IC26.1 PASS to the indexed sweep and keeps the two BW verdicts separate', () => {
  check(String.raw`
point()
point(2)
index = base / history / 'psf/A/psf/runObjFile'
index.parent.mkdir(parents=True)
index.write_text('HEADER\n"axlParamFlag" "true"\n"#maeHistoryName" "Interactive.7"\n"#maeTestName" "A"\nTYPE\n' +
    ''.join(f') PROP(\n"#maeDesignPoint" {i}\n"#maeCorner" "nom"\n"#pointID" {i}\n"dataDir" "../../../{i}/A"\n)\n'
            for i in (2,1)) + 'END\n')
csv = (',,Parameter,Nominal,,,\n\n' + header +
       'Parameters: c_val=1p,,,,,,\n1,A,Vout,,,,\n1,A,BW,158.8e6,> 1G,,fail\n'
       'Parameters: c_val=100f,,,,,,\n2,A,Vout,,,,\n2,A,BW,1.588e9,> 1G,,pass\n')
live = Client([["A","nominal","PASS"]],csv)
out = collect(live,req)
assert out["execution_outcome"]=="succeeded" and out["verification_state"]=="verified_fail", out
assert {p["design_point"]:p["verification_state"] for p in out["points"]}=={1:"verified_fail",2:"verified_pass"}
index.write_text(index.read_text().replace("../../../2/A","../../../1/A"))
assert collect(live,req)["execution_outcome"]=="unknown"
`)
})

it('checks LSCS cluster files only in the bound physical History and never follows stale netlists', () => {
  check(String.raw`
req.update(mode="LSCS", execution="cluster", resolved_results_dir=str(base))
old = point(hist="Interactive.6").parent / "netlist"
old.mkdir()
(old / "input.scs").write_text("stale")
psf = point()
log = psf / "spectre.out"
log.write_text("User: alice   Host: compute01   PID: 1\n" + log.read_text())
obj = psf / "runObjFile"
header = obj.read_text()
obj.write_text(header.replace("TYPE", '"netlistDir" "../netlist"\nTYPE'))
netlist = psf.parent / "netlist"
assert collect(None, dict(req,execution="local"))["execution_outcome"] == "succeeded"
assert collect(None, dict(req,mode="ICRP"))["execution_outcome"] == "succeeded"
assert collect(None, req)["execution_outcome"] == "unknown" and not netlist.exists()
netlist.symlink_to(old)
assert collect(None, req)["execution_outcome"] == "unknown"
netlist.unlink()
netlist.mkdir()
source = netlist / "input.scs"
source.symlink_to(old / "input.scs")
assert collect(None, req)["execution_outcome"] == "unknown"
source.unlink()
source.touch()
assert collect(None, req)["execution_outcome"] == "unknown"
source.write_text("simulator lang=spectre\n")
out = collect(None, req)
assert out["execution_outcome"] == "succeeded", out
p, = out["points"]
assert p["netlist_file"] == str(source) and p["psf_dir"] == str(psf) and p["host"]=="compute01"
assert collect(None, dict(req,resolved_results_dir=str(base.parent)))["execution_outcome"] == "unknown"
alias = root / "logical"
alias.symlink_to(base, target_is_directory=True)
original = obj.read_text()
obj.write_text(original.replace("../netlist", str(alias / netlist.relative_to(base))))
assert collect(None, dict(req, results_dir=str(alias)))["execution_outcome"] == "succeeded"
assert collect(None, req)["execution_outcome"] == "unknown"
obj.write_text(original.replace("../netlist", str(old)))
out = collect(None,req)
assert out["execution_outcome"] == "unknown" and out["points"][0]["reported_netlist_dir"] == str(old)
log.write_text("spectre completes with 1 error.\n")
assert collect(None,req)["execution_outcome"] == "failed"
`)
})

it('records the original IC26.1 Detail near as out of spec only for a valid per-point measurement', () => {
  check(String.raw`
req.update(ic="IC261", tests=["AC"])
point(test="AC")
hits = [["AC","nom","PASS"]]
csv = ",Parameter,Nominal,,,\n\n\n" + header[6:] + "AC,Vout,,,,\nAC,BW,934.1e6,> 1G,,near\n"
out = collect(Client(hits,csv),req)
assert out["execution_outcome"] == "succeeded" and out["verification_state"] == "verified_fail", out
detail = json.loads((root/out["detail_file"]).read_text())
assert detail["points"][0]["outputs"]["BW"] == dict(value="934.1e6",spec="> 1G",verdict="near",state="verified_fail")
for text, state in [(csv.replace("934.1e6","NaN"),"measure_invalid"),
                    (csv.replace("> 1G",""),"unverified"),
                    (csv.replace("near","error"),"measure_invalid"),
                    (csv.replace("near","Near"),"verified_fail")]:
    assert collect(Client(hits,text),req)["verification_state"] == state
assert collect(Client(hits,csv),dict(req,ic="IC251"))["verification_state"] == "measure_invalid"
req.update(corners=["Nominal","hot"])
point(2,"AC","hot")
both = "Test,Output,Nominal,hot,Spec,Weight,Pass/Fail\nAC,BW,934.1e6,1.1e9,> 1G,,near\n"
assert collect(Client(hits+[["AC","hot","PASS"]],both),req)["verification_state"] == "measure_invalid"
`)
})

