"""Read one bound Maestro History. The active results in the CIW are never used."""
import csv
from collections import Counter, defaultdict
import io
import json
import math
import os
from pathlib import Path
import re
import stat
import tempfile

MAX_POINTS = 100_000
MAX_EXPORT = 16 * 1024 * 1024
PREVIEW = 12


def _name(value):
    return (isinstance(value, str) and re.fullmatch(r"[ -~]{1,256}", value)
            and value.strip() == value and value not in (".", "..")
            and "/" not in value and "\\" not in value)


def _corner(value):
    # The PSF run object spells the setup's Nominal corner "nom".
    return "Nominal" if value in ("nom", "nominal") else value


def _read(path, limit=256 * 1024, *, tail=False, head=False):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as f:
        info = os.fstat(f.fileno())
        if not stat.S_ISREG(info.st_mode):
            raise ValueError("file type")
        if tail:
            f.seek(max(0, info.st_size - limit))
        data = f.read(limit if head else limit + 1)
        if len(data) > limit:
            raise ValueError("size limit")
        return data.decode("utf-8", errors="replace" if tail or head else "strict")


def _file(path):
    try:
        info = path.lstat()
        return stat.S_ISREG(info.st_mode) and info.st_size > 0
    except FileNotFoundError:
        return False


def _waves(psf):
    # Spectre's PSF log indexes the data files. Logs, empty markers, *.info
    # and an unrelated analysis left in the same directory are insufficient.
    log = _read(psf / "logFile")
    entries = re.findall(r'"analysisInst"\s*\(\s*"([^"]+)"\s*"([^"]+)"', log)
    files = [name for kind, name in entries if "info" not in kind.lower()]
    if not log.rstrip().endswith("END") or not files:
        return False
    return all(_name(name) and _file(psf / name) and
               (not name.endswith(".tran.tran") or _file(psf / (name + ".psfxl")))
               for name in files)


def _lscs_paths(point, psf, header, logical_dir):
    # Check the point evidence below History/point/Test, never in
    # History/psf/Test (the aggregate) or the current ASI results session.
    point["psf_dir"] = str(psf)
    log = _read(psf / "spectre.out", 8192, head=True)
    host = re.search(r"(?m)^User:\s+\S+\s+Host:\s+([A-Za-z0-9_.-]{1,256})\s", log)
    if host:
        point["host"] = host[1]
    netlist = psf.parent / "netlist"
    source = netlist / "input.scs"
    point["netlist_file"] = str(source)
    dirs = re.findall(r'^\s*"netlistDir"\s+"([^"\n]*)"\s*$', header, re.M)
    if dirs and dirs not in (["../netlist"], [str(netlist)], [str(logical_dir)]):
        # Do not follow a path supplied by the run object into another History.
        point["reported_netlist_dir"] = dirs[0][:4096]
        point["reason"] = "runObjFile 的 netlistDir 与本次 History 点目录不符"
        return False
    if netlist.is_symlink() or not _file(source):
        point["reason"] = "本次 History 的 netlist/input.scs 缺失、为空或路径含链接"
        return False
    return True


def _point(psf, history, test, index, lscs_cluster, base):
    point = dict(test=test, point=index, state="unknown", verification_state="unverified")
    try:
        if psf.resolve(strict=True) != psf:
            return point
        header = _read(psf / "runObjFile").partition("\nTYPE\n")[0]
        def field(key):
            value, = re.findall(r'^\s*"#mae' + key + r'"\s+"([^"\n]+)"\s*$', header, re.M)
            return value
        if field("HistoryName") != history or field("TestName") != test:
            return point
        corner = _corner(field("Corner"))
        design, = re.findall(r'^\s*"#maeDesignPoint"\s+([1-9]\d*)\s*$', header, re.M)
        if not _name(corner):
            return point
        point.update(corner=corner, design_point=int(design))
        # Only accept the supplied results root alias, verified by _points against its physical root.
        logical_dir = base / history / str(index) / test / "netlist"
        paths_ok = not lscs_cluster or _lscs_paths(point, psf, header, logical_dir)
        log = _read(psf / "spectre.out", 65536, tail=True)
        end = re.search(r"(?im)^spectre completes with (\d+) errors?\b[^\n]*\s*\Z", log)
        if not end or not stat.S_ISREG((psf / ".simDone").lstat().st_mode):
            return point
        if int(end[1]):
            point["state"] = "failed"
        elif paths_ok:
            point["state"] = "missing_waveform"
            if _waves(psf):
                point["state"] = "succeeded"
    except (OSError, ValueError):
        # A missing file, incomplete NFS view or ambiguous header is not a pass.
        point["reason"] = "点文件缺失或无法核实"
    return point


def _sweep_map(folder, history, test):
    # Per-point runObjFile can report design point 1 for every step of a sweep.
    # The Test-wide PSF is the explicit mapping from point folder to design ID.
    path = folder / "psf" / test / "psf" / "runObjFile"
    if not path.exists():
        return {}
    if path.resolve(strict=True) != path:
        raise ValueError("linked run index")
    contents = _read(path, MAX_EXPORT)
    header, _, data = contents.partition("\nTYPE\n")
    if '"axlParamFlag" "true"' not in header:
        return {}
    if (not data.rstrip().endswith("END")
            or re.findall(r'"#maeHistoryName"\s+"([^"]+)"', header) != [history]
            or re.findall(r'"#maeTestName"\s+"([^"]+)"', header) != [test]):
        raise ValueError("inconsistent sweep index")
    result = {}
    for block in re.findall(r'\)\s+PROP\(\s*([^()]*)\)', data):
        if '"#pointID"' not in block:
            continue
        point, = re.findall(r'"#pointID"\s+([1-9]\d*)\b', block)
        design, = re.findall(r'"#maeDesignPoint"\s+([1-9]\d*)\b', block)
        corner, = re.findall(r'"#maeCorner"\s+"([^"]+)"', block)
        directory, = re.findall(r'"dataDir"\s+"([^"]+)"', block)
        if directory != f"../../../{point}/{test}" or int(point) in result:
            raise ValueError("ambiguous sweep index")
        result[int(point)] = (_corner(corner), int(design))
    if not result:
        raise ValueError("empty sweep index")
    return result


def _points(req):
    base = Path(req["results_dir"])
    if not base.is_absolute():
        raise ValueError("results_dir")
    resolved = base.resolve(strict=True)
    if req.get("resolved_results_dir") is not None and str(resolved) != req["resolved_results_dir"]:
        raise ValueError("results root changed")
    lscs_cluster = req.get("mode") == "LSCS" and req.get("execution") == "cluster"
    folder = resolved / req["history"]
    if not folder.exists():
        return []
    if folder.is_symlink():
        raise ValueError("history link")
    tests = set(req["tests"])
    points = []
    with os.scandir(folder) as entries:
        for count, entry in enumerate(entries):
            if count > MAX_POINTS + 1024:
                raise ValueError("entry limit")
            if not re.fullmatch(r"[1-9][0-9]*", entry.name):
                continue
            if not entry.is_dir(follow_symlinks=False):
                raise ValueError("point directory")
            with os.scandir(entry.path) as children:
                for n, child in enumerate(children):
                    if n > 1024 or len(points) >= MAX_POINTS:
                        raise ValueError("point limit")
                    if child.name in tests:
                        points.append(_point(Path(child.path) / "psf", req["history"],
                                             child.name, int(entry.name), lscs_cluster, base))
    mappings = {t: _sweep_map(folder, req["history"], t) for t in tests}
    for p in points:
        mapping = mappings[p["test"]]
        if mapping:
            corner, design = mapping[p["point"]]
            if p.get("corner") != corner or p.get("design_point") not in (1, design):
                raise ValueError("conflicting sweep identity")
            p.update(design_point=design, sweep=True)
    counts = Counter(p["test"] for p in points)
    if any(m and len(m) != counts[t] for t, m in mappings.items()):
        raise ValueError("missing sweep record")
    return sorted(points, key=lambda p: (p["test"], p["point"]))


def _live(client, req, root):
    # IC26.1 maeCheckSimStatus gives (test corner PASS/FAIL) per run.
    # Detail does not support ?testName. Join all tests by identity below.
    session, history = map(json.dumps, (req["session"], req["history"]))
    guard = f"ipcGetPid()=={int(req['pid'])} && " if "pid" in req else ""
    with tempfile.TemporaryDirectory(dir=root) as tmp:
        status, detail = Path(tmp) / "status.json", Path(tmp) / "detail.csv"
        if not str(tmp).isascii() or not str(tmp).isprintable():
            raise ValueError("SKILL path")
        code = f"""let((hits cfg exported nsFile nsCount nsSeed nsFirst)
          when({guard}member({session} maeGetSessions()) &&
               axlGetHistoryEntry(axlGetMainSetupDB({session}) {history})>0
            hits=maeCheckSimStatus({session} {history})
            cfg=car(errset(maeGetMonteCarloOptions(?session {session} ?history {history}) nil))
            when(listp(cfg)
              nsCount=cadr(assoc("numPoints" cfg))
              nsSeed=cadr(assoc("seed" cfg))
              nsFirst=cadr(assoc("firstPoint" cfg)))
            exported=car(errset(maeExportOutputView(?session {session} ?historyName {history}
              ?view "Detail" ?fileName {json.dumps(str(detail))}) nil))
            when(hits && length(hits)<={MAX_POINTS}
              nsFile=outfile({json.dumps(str(status))})
              unwindProtect(progn(
                fprintf(nsFile "[[%L,%L,%L,%L,%d]" {history}
                        if(integerp(nsCount) nsCount -1) if(integerp(nsSeed) nsSeed -1)
                        if(integerp(nsFirst) nsFirst 1) if(exported 1 0))
                foreach(hit hits
                  fprintf(nsFile ",[%L,%L,%L]" car(hit) cadr(hit) caddr(hit)))
                fprintf(nsFile "]"))
                close(nsFile))
              t)))"""
        result = client.execute_skill(code, timeout=10, retry_connect=False)
        if not result.ok or result.errors or result.output.strip() != "t":
            raise ValueError("no live result")
        meta, *hits = json.loads(_read(status, MAX_EXPORT))
        name, count, seed, first, exported = meta
        if name != req["history"] or not hits:
            raise ValueError("unknown history")
        try:
            csv_text = _read(detail, MAX_EXPORT) if exported else ""
        except (OSError, ValueError):
            csv_text = ""
        return hits, count, seed, first, csv_text


def _measure(value, spec, verdict, ic):
    if value.lower() in ("wave", "waveform") and not spec and not verdict:
        return "unverified"
    # The Detail view may print an engineering suffix and a unit.
    number = re.fullmatch(r"([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)\s*[a-zA-ZµΩ%]*", value)
    if not number or not math.isfinite(float(number[1])):
        return "measure_invalid"
    if not spec:
        return "unverified"
    # IC26.1 Explorer defines near as outside the specification by at most 10%.
    if ic == "IC261" and verdict.lower() == "near":
        return "verified_fail"
    return {"pass": "verified_pass", "passed": "verified_pass",
            "fail": "verified_fail", "failed": "verified_fail"}.get(verdict.lower(), "measure_invalid")


def _verification(states):
    for state in ("measure_invalid", "verified_fail", "unverified"):
        if state in states:
            return state
    return "verified_pass" if states else "unverified"


def _metrics(text, points, ic):
    """Accept identifiable Detail cells only. Never distribute one verdict across corners."""
    if not text.strip():
        return "unverified"
    values = defaultdict(dict)
    outputs = defaultdict(set)
    waveform_rows = set()
    header = None
    for raw in csv.reader(io.StringIO(text.lstrip("\ufeff")), strict=True):
        row = [x.strip() for x in raw]
        if not any(row) or row[0].startswith("Parameters:"):
            continue
        offset = int(row[0] == "Point")
        if row[offset:offset+2] == ["Test", "Output"]:
            if row[-3:] != ["Spec", "Weight", "Pass/Fail"] or len(row) < offset + 6:
                return "measure_invalid"
            header, numbered = row, offset
            continue
        if header is None:
            continue
        if len(row) != len(header):
            return "measure_invalid"
        design = int(row[0]) if numbered else 1
        test, output = row[numbered:numbered+2]
        if not test or not output:
            return "measure_invalid"
        # An unmeasured waveform is a blank Detail row on IC26.1.
        if not any(row[numbered+2:]):
            waveform_rows.add((test, design))
            continue
        outputs[test].add(output)
        for i in range(numbered+2, len(row)-3):
            key = test, design, _corner(header[i])
            if output in values[key]:
                return "measure_invalid"
            verdict = row[-1] if len(row) == numbered + 6 else ""
            state = _measure(row[i], row[-3], verdict, ic)
            values[key][output] = dict(value=row[i], spec=row[-3], verdict=verdict, state=state)
    if not values:
        return "unverified"
    for p in points:
        data = values.pop((p["test"], p["design_point"], p["corner"]), {})
        p["outputs"] = data
        if not outputs[p["test"]] and (p["test"], p["design_point"]) in waveform_rows:
            p["verification_state"] = "unverified"
            continue
        p["verification_state"] = (_verification([m["state"] for m in data.values()])
                                   if data and data.keys() == outputs[p["test"]] else "measure_invalid")
    if values:
        return "measure_invalid"
    return _verification([p["verification_state"] for p in points])


def _assess(req, answer, points, live):
    tests = req["tests"]
    corners = {_corner(c) for c in req["corners"]} or {"Nominal"}
    mc = req.get("expected_seed") is not None or req["history"].startswith("MonteCarlo.")
    hits, count, seed, first, text = live or ([], None, None, 1, "")
    samples = count if mc and type(count) is int and count > 0 else 1
    expected = req.get("expected_points") or samples * len(corners)
    if not mc and not req.get("expected_points") and points and all(p.get("sweep") for p in points):
        expected = len(points) // len(tests)
    actual = Counter((p["test"], p.get("corner")) for p in points)
    states = Counter(p["state"] for p in points)
    per_test = Counter(p["test"] for p in points)
    progress = dict(expected=len(tests) * expected, observed=len(points),
                    completed=states["succeeded"], failed=states["failed"],
                    missing=sum(max(0, expected - per_test[t]) for t in tests),
                    unknown=states["unknown"], missing_waveform=states["missing_waveform"])
    answer["progress"] = progress
    if states["failed"]:
        answer.update(execution_outcome="failed", reason="Spectre 报告仿真错误")
        return
    if live:
        checked = Counter()
        for test, corner, status in hits:
            if test not in tests or not _name(corner):
                answer["reason"] = "History 返回了意外的 Test 或 Corner"
                return
            if status == "FAIL":
                progress["maestro_failed"] = sum(row[2] == "FAIL" for row in hits)
                answer.update(execution_outcome="failed", reason="Maestro 报告 Test 或 Corner 仿真失败",
                              failed_test=test, failed_corner=corner)
                return
            if status != "PASS":
                answer["reason"] = "Maestro 点状态不明确"
                return
            checked[test, _corner(corner)] += 1
        # Some releases aggregate over sweep steps. Require full PSF evidence below.
        aggregate = all(p.get("sweep") for p in points) and checked == Counter({k: 1 for k in actual})
        if checked != actual and not aggregate:
            answer["reason"] = "Maestro 逐点状态与 PSF 记录不一致"
            return
    if mc:
        if (type(count) is not int or count <= 0 or type(seed) is not int or seed < 0
                or type(first) is not int or first <= 0):
            answer["reason"] = "缺少 Monte Carlo History 点数或种子证据"
            return
        answer["monte_carlo"] = dict(num_points=count, seed=seed, first_point=first)
        if count * len(corners) != expected or req.get("expected_seed") not in (None, seed):
            answer["reason"] = "Monte Carlo 点数或种子与预期不符"
            return
    if states["unknown"] or states["missing_waveform"]:
        answer["reason"] = next((p["reason"] for p in points if "netlist_file" in p and p.get("reason")),
                                "逐点身份、完成日志或 PSF 波形不完整")
        return
    # Count per Test, not across the whole run. Duplicate design points
    # cannot fill gaps, even if the total count looks right.
    ids = defaultdict(set)
    for p in points:
        ids[p["test"], p["corner"]].add(p["design_point"])
    groups, extra = divmod(expected, len(corners))
    start = first if mc else 1
    if (extra or len(ids) != len(tests) * len(corners) or
            any(c not in corners or len(group) != groups or actual[t, c] != groups
                or min(group) != start or max(group) != start + groups - 1
                for (t, c), group in ids.items())):
        answer["reason"] = "Test、Corner 或设计点缺失、重复或数量不符"
        return
    answer["execution_outcome"] = "succeeded"
    try:
        state = _metrics(text, points, req.get("ic"))
    except (ValueError, csv.Error):
        state = "measure_invalid"
    answer.update(verification_state=state, reason={
        "unverified": "仿真已完成，缺少可核验的逐点规格判定",
        "verified_pass": "逐点仿真及规格检查通过",
        "verified_fail": "仿真已完成，存在未达标的指标",
        "measure_invalid": "仿真已完成，逐点测量值或规格证据不完整",
    }[state])


def _save(root, req, points, answer):
    with tempfile.TemporaryDirectory(dir=root) as tmp:
        path = Path(tmp) / "maestro-points.json"
        with path.open("x", encoding="utf-8") as f:
            os.fchmod(f.fileno(), 0o600)
            json.dump(dict(answer, run_id=req["run_id"], design=req["design"], points=points),
                      f, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
        os.replace(path, root / path.name)
        answer["detail_file"] = path.name


def collect(client, req) -> dict:
    """The worker has bound the session, design, PID, History and private run root."""
    answer = dict(execution_outcome="unknown", verification_state="unverified",
                  reason="无法核实指定 History 的结果", points=[])
    try:
        history, tests, corners = req["history"], req["tests"], req["corners"]
        if (not _name(history) or history in ("t", "nil") or not _name(req["session"])
                or not isinstance(tests, list) or not 1 <= len(tests) <= 128
                or not isinstance(corners, list) or len(corners) > 65536
                or not all(map(_name, tests + corners)) or len(set(tests)) != len(tests)
                or len(set(map(_corner, corners))) != len(corners)):
            return answer
        for key, minimum in (("expected_points", 1), ("expected_seed", 0)):
            value = req.get(key)
            if value is not None and (type(value) is not int or value < minimum):
                return answer
        root = Path(req["root"])
        if not root.is_absolute() or root.resolve(strict=True) != root or not root.is_dir():
            return answer
        answer.update(history=history, source="history_psf" if client is None else "maestro_and_psf")
        live = _live(client, req, root) if client is not None else None
        points = _points(req)
        _assess(req, answer, points, live)
        if points:
            _save(root, req, points, answer)
            answer.update(points=[{k: v for k, v in p.items() if k != "outputs"}
                                  for p in points[:PREVIEW]], truncated=len(points) > PREVIEW)
    except Exception:
        # Bridge exceptions may carry raw commands, credentials or CIW output.
        answer.update(execution_outcome="unknown", verification_state="unverified",
                      reason="无法读取或完整保存指定 History 的证据")
    return answer
