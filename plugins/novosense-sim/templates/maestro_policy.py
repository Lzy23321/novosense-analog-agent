"""IC26.1 Maestro policy adapter. Never save the setup or edit a policy file."""

import hashlib
import json
import os
from pathlib import Path
import re
import stat
import tempfile

from virtuoso_bridge.virtuoso.skill_output import is_single_complete_skill_list, parse_sexpr


_JOB_TYPES = ("simulation", "netlisting")
_FIELDS = ("name", "jobqueue", "distributionmethod", "maxjobs", "defaultcpuvalue")
_BACKUP = "maestro-policy.json"
_LIMIT = 4 * 1024 * 1024


class _NotStarted(RuntimeError):
    """CIW positively rejected a request before the first setter."""


def _check(ok, message):
    if not ok:
        raise ValueError(message)


def _string(value, empty=False):
    _check(isinstance(value, str) and (empty or value) and len(value) <= 4096
           and re.fullmatch(r"[ -~]*", value), "Maestro requires printable ASCII strings")
    return value


def _literal(value):
    # Neither symbols nor expressions can come from the request or recovery file.
    if value is None:
        return "nil"
    if value is True:
        return "t"
    if isinstance(value, list):
        return "list(" + " ".join(map(_literal, value)) + ")"
    return json.dumps(_string(value, empty=True))


def _count(value):
    if isinstance(value, str) and re.fullmatch(r"[0-9]{1,6}", value):
        value = int(value)
    _check(type(value) is int and 1 <= value <= 65536, "Invalid Maestro resource count")
    return value


# IC26.1 returns DPLs of symbol/string pairs. Encode keys as data and
# distinguish unsupported values from empty strings before any mutation.
# asiGetNetlistDir creates directories. The results getter is read-only and can
# legitimately return nil for a Test with no simulation history.
_QUERY = """
prog((nsSession nsDesign nsMode nsResults nsTests nsCorners nsRows nsOptions
      nsLocalPsf nsOwn nsPolicy nsAsi nsUni nsX nsDir nsMt nsNum nsState nsSite
      nsPack nsWritten nsOk)
  nsPack=lambda((p)
    when(p
      mapcar(lambda((k)
        list(symbolToString(k) when(stringp(get(p k)) get(p k)))) p->?)))
  nsSession=%s
  unless(ipcGetPid()==%d && member(nsSession maeGetSessions()) &&
         equal(errset(axlIsSessionReadOnly(nsSession) nil) list(nil))
    return(list("rejected" "PID, session or Editing check failed")))
  nsDesign=list(axlGetSessionLibName(nsSession) axlGetSessionCellName(nsSession)
                axlGetSessionViewName(nsSession))
  nsMode=maeGetJobControlMode(?session nsSession)
  nsResults=axlGetResultsLocation(axlGetMainSetupDB(nsSession))
  when(equal(nsMode "LSCS")
    nsLocalPsf=errset(envGetVal("adexl.results" "useLocalPsfDir") nil))
  nsTests=maeGetSetup(?session nsSession ?typeName "tests" ?enabled t)
  nsCorners=maeGetSetup(?session nsSession ?typeName "corners" ?enabled t)
  when(length(nsTests)>128 || length(nsCorners)>65536
    return(list("rejected" "Too many enabled tests or corners")))
  foreach(nsTest cons(nil nsTests)
    nsOwn=when(nsTest maeHasTestJobPolicy(nsTest ?session nsSession))
    foreach(nsKind list("simulation" "netlisting")
      nsPolicy=if(nsOwn then
        maeGetJobPolicy(?session nsSession ?testName nsTest ?jobType nsKind)
      else
        maeGetJobPolicy(?session nsSession ?jobType nsKind))
      unless(nsPolicy return(list("rejected" "Missing job policy")))
      nsRows=cons(list(nsTest nsKind nsOwn funcall(nsPack nsPolicy)) nsRows))
    when(nsTest
      nsAsi=maeGetTestSession(nsTest ?session nsSession)
      nsDir=when(nsAsi car(errset(asiGetResultsNetlistDir(nsAsi) nil)))
      nsUni=when(nsAsi car(errset(asiGetHighPerformanceOptionVal(nsAsi 'uniMode) nil)))
      nsX=equal(nsUni "Spectre X")
      nsMt=when(nsUni car(errset(asiGetHighPerformanceOptionVal(nsAsi
                          if(nsX then 'spectreXMtOption else 'mtOption)) nil)))
      nsNum=when(nsUni car(errset(asiGetHighPerformanceOptionVal(nsAsi
                          if(nsX then 'spectreXNumThreads else 'numThreads)) nil)))
      nsOptions=cons(list(nsTest nsDir nsUni nsMt nsNum) nsOptions)))
  nsState=list(nsDesign nsMode nsResults nsTests nsCorners nsLocalPsf reverse(nsRows) reverse(nsOptions))
  %s
  return(list("ok" ipcGetPid() nsSession nsState)))
"""


def _execute(client, req, body=""):
    pid = req["pid"]
    _check(type(pid) is int and pid > 0, "Invalid Virtuoso PID")
    session = _string(req["session"])
    source = _QUERY % (_literal(session), pid, body)
    _check(len(source) <= _LIMIT, "Maestro request too large")
    result = client.execute_skill(source, timeout=10, retry_connect=False)
    raw = (result.output or "").strip()
    _check(result.status == "success" and not result.errors and len(raw) <= _LIMIT
           and is_single_complete_skill_list(raw), "Maestro SKILL failed or response incomplete")
    data = parse_sexpr(raw)
    if len(data) == 2 and data[0] == "rejected":
        raise _NotStarted(str(data[1])[:256])
    _check(len(data) == 4 and data[:3] == ["ok", str(pid), session],
           "Maestro response identity mismatch")
    return data[3]


def _threads(uni, option, number):
    if uni not in ("Spectre", "APS", "Spectre X"):
        return None
    if option == "Disable":
        return 1
    if option == "Manual" and isinstance(number, str) and re.fullmatch(r"[1-9][0-9]{0,5}", number):
        return _count(number)
    return None


def _dpl(pairs):
    _check(isinstance(pairs, list) and pairs, "Missing Maestro DPL")
    result = {}
    for pair in pairs:
        _check(isinstance(pair, list) and len(pair) == 2, "Invalid Maestro DPL entry")
        key, value = pair
        _check(re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", _string(key)) and key not in result
               and key not in ("nil", "t"), "Invalid or duplicate Maestro property")
        result[key] = _string(value, empty=True)
    return result


def _digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()


def _decode(req, state, *, legacy=False):
    # Older recovery records predate the storage probe. An errset failure
    # (nil) must remain distinct from a successful disabled setting ((nil)).
    if len(state) == 7:
        state = [*state[:5], None, *state[5:]]
    design, mode, results, tests, corners, local_psf, rows, options = state
    use_local = None
    if isinstance(local_psf, list) and len(local_psf) == 1:
        if local_psf[0] is None:
            use_local = False
        elif local_psf[0] is True:
            use_local = True
    _check(isinstance(design, list) and len(design) == 3 and all(map(_string, design))
           and (req.get("design") is None or design == req["design"]), "Maestro design mismatch")
    _check(mode in ("LSCS", "ICRP"), "Unknown Maestro job control mode")
    tests, corners = tests or [], corners or []
    for names, limit in ((tests, 128), (corners, 65536)):
        _check(isinstance(names, list) and len(names) <= limit and all(map(_string, names))
               and len(set(names)) == len(names), "Invalid Maestro tests or corners")
    expected = [(test, kind) for test in [None, *tests] for kind in _JOB_TYPES]
    policies = []
    for (test, kind, own, values), key in zip(rows, expected, strict=True):
        _check((test, kind) == key and (own is True or own is None), "Invalid Maestro policy scope")
        if not legacy:
            props = _dpl(values)
            values = [props.get(k) for k in _FIELDS]
        name, queue, method, jobs, cpu = values
        for value in values:
            if value is not None:
                _string(value, empty=True)
        local = method == "Local"
        policies.append(dict(test=test, jobType=kind, method=_string(method),
                             name=name or "", queue=queue or "", maxJobs=_count(jobs),
                             cpuPerJob=1 if local and not cpu else _count(cpu),
                             inherited=test is not None and not own, raw=values))
    thread_options, threads, dirs = {}, {}, []
    for (test, path, uni, mt, number), key in zip(options or [], tests, strict=True):
        _check(test == key, "Incomplete Maestro Test options")
        if path:
            dirs.append(_string(path))
        thread_options[test] = [uni, mt, number]
        threads[test] = _threads(uni, mt, number)
    # Never let a partial directory list look like complete cluster coverage.
    return dict(pid=req["pid"], session=req["session"], design=design, mode=mode,
                use_local_psf_dir=use_local, results_dir=_string(results or "", empty=True),
                netlist_dirs=dirs if len(dirs) == len(tests) else [], tests=tests,
                corners=corners, policies=policies, threads=threads, thread_options=thread_options,
                policy_digest=_digest(rows))


def snapshot(client, req):
    return _decode(req, _execute(client, req))


def _plan(current, target, *, legacy=False):
    """Map each independent policy or thread setting to (original, intended)."""
    cluster = target["execution"] == "cluster"
    _check(cluster or target["execution"] == "local", "Invalid execution")
    if cluster:
        name, queue = _string(target["policy"]), _string(target["queue"])
    jobs, cpu = _count(target["max_jobs"]), _count(target["cpu_per_job"])
    changes = {}
    for row in current["policies"]:
        if row["inherited"]:
            continue
        old = row["raw"]
        new = old.copy()
        if cluster:
            new[:3] = [name, queue, "LBS"]
        elif row["method"] != "Local":
            new[:3] = [None, None, "Local"]
        # IC26.1 shares settings across bindings with the same policy name.
        # Writing a smaller netlisting limit last would also lower simulation.
        if (row["maxJobs"] > jobs or (row["jobType"] == "simulation" and row["maxJobs"] != jobs)
                or (cluster and not legacy and old[:3] != new[:3])):
            new[3] = str(jobs)
        if cpu != row["cpuPerJob"] or (cluster and not old[4]):
            new[4] = str(cpu)
        if new != old:
            changes[row["test"], row["jobType"]] = old, new
    if target.get("threads") is not None:
        count = _count(target["threads"])
        for test, old in current["thread_options"].items():
            if current["threads"][test] == count:
                continue
            uni, mt, number = old
            _check(uni in ("Spectre", "APS", "Spectre X") and isinstance(mt, str)
                   and isinstance(number, str), "Unknown Test threading options")
            changes[test, "threads"] = old, [uni, "Manual", str(count)]
    return changes


def _receipt(req, key):
    # A Host restart retains the bound CIW. A different process cannot claim
    # these readbacks. Only a generated identifier ever becomes a SKILL symbol.
    return "'r" + _digest([_identity(req), key])


def _switch(key, old, new):
    return key[1] != "threads" and old[:3] != new[:3]


def _policies(state):
    return {(test, kind): _dpl(pairs) for test, kind, own, pairs in state[-2] if not test or own}


def _readback(client, req, switches):
    if not switches:
        return _execute(client, req), {}
    saved = " ".join(f"funcall(nsPack get('nsMaestroPolicyReadback {_receipt(req, k)}))" for k in switches)
    state, receipts = _execute(client, req, f"nsState=list(nsState list({saved}))")
    return state, {k: _dpl(pairs) for k, pairs in zip(switches, receipts, strict=True) if pairs}


def _write(client, req, state, changes, *, applying=False):
    # A single CIW evaluation compares the entire snapshot and performs the
    # writes. No Bridge round trip between the comparison and the first setter.
    code = [f'unless(equal(nsState {_literal(state)}) return(list("rejected" "Snapshot changed")))']
    site = req["target"]["policy"] if applying and req["target"]["execution"] == "cluster" else None
    if site:
        name = _literal(site)
        code.append(f"""
          nsSite=maeGetJobPolicyByName({name} ?session nsSession)
          unless(nsSite && equal(nsSite->distributionmethod "LBS") &&
                 equal(nsSite->jobqueue {_literal(req["target"]["queue"])}) &&
                 (!nsSite->name || equal(nsSite->name {name})) &&
                 forall(nsKey nsSite->?
                   nsKey && nsKey!=t && pcreMatchp("^[A-Za-z_][A-Za-z0-9_]*$" symbolToString(nsKey)) &&
                   strlen(symbolToString(nsKey))<=4096 && stringp(get(nsSite nsKey)) &&
                   strlen(get(nsSite nsKey))<=4096 && !pcreMatchp("[^ -~]" get(nsSite nsKey)))
            return(list("rejected" "Named LBS policy unavailable")))""")
        # A named policy can share settings. Never change a binding outside
        # the enabled scopes whose complete snapshots we own.
        if any(key[1] != "threads" for key in changes):
            code.append(f"""
              foreach(nsOther maeGetSessions()
                foreach(nsTest cons(nil maeGetSetup(?session nsOther ?typeName "tests" ?enabled 'all))
                  when((!equal(nsOther nsSession) || (nsTest && !member(nsTest nsTests))) &&
                       (!nsTest || maeHasTestJobPolicy(nsTest ?session nsOther))
                    foreach(nsKind list("simulation" "netlisting")
                      nsPolicy=if(nsTest then
                        maeGetJobPolicy(?session nsOther ?testName nsTest ?jobType nsKind)
                      else maeGetJobPolicy(?session nsOther ?jobType nsKind))
                      when(nsPolicy && equal(nsPolicy->name {name})
                        return(list("rejected" "Named policy in use outside this run")))))))""")
    for (test, kind), (old, new) in changes.items():
        if kind == "threads":
            code.append(f"nsAsi=maeGetTestSession({_literal(test)} ?session nsSession)")
            keys = ("spectreXMtOption", "spectreXNumThreads") if old[0] == "Spectre X" else ("mtOption", "numThreads")
            for i, key in enumerate(keys, 1):
                if old[i] != new[i]:
                    code.append(f"""unless(asiSetHighPerformanceOptionVal(nsAsi '{key} {_literal(new[i])})
                         return(list("failed" "Thread option write failed")))""")
            continue
        args = f"?session nsSession ?jobType {_literal(kind)}"
        if test is not None:
            args += f" ?testName {_literal(test)}"
        switch = applying and _switch((test, kind), old, new)
        if switch and site:
            code.append(f"""nsPolicy=copy(nsSite)
              nsPolicy->name={name}
              nsPolicy->maxjobs={_literal(new[3])}
              nsPolicy->defaultcpuvalue={_literal(new[4])}""")
        elif isinstance(new, dict):
            # Rebuild from validated string pairs, never load/eval a saved DPL.
            pairs = _literal([[k, v] for k, v in new.items()])
            code.append(f"""nsPolicy=cons(nil foreach(mapcan pair {pairs}
                list(stringToSymbol(car(pair)) cadr(pair))))""")
        else:
            code.append(f"nsPolicy=copy(maeGetJobPolicy({args}))")
            code.append('unless(nsPolicy return(list("failed" "Job policy unavailable")))')
            for key, a, b in zip(_FIELDS, old, new, strict=True):
                if a != b:
                    code.append(f"remprop(nsPolicy '{key})" if b is None else f"nsPolicy->{key}={_literal(b)}")
        code.append(f"nsOk=car(errset(maeSetJobPolicy(nsPolicy {args}) nil))")
        if switch:
            # ADE fills omitted properties with defaults. Capture the actual
            # write in this CIW evaluation, even on setter error or lost reply.
            token = _receipt(req, (test, kind))
            code.append(f"""nsWritten=maeGetJobPolicy({args})
                putprop('nsMaestroPolicyReadback copy(nsWritten) {token})""")
            if site:
                code.append("""unless(forall(nsKey nsPolicy->?
                    equal(get(nsWritten nsKey) get(nsPolicy nsKey)))
                    return(list("failed" "Named LBS policy readback mismatch")))""")
        code.append('unless(nsOk return(list("failed" "Job policy write failed")))')
    try:
        _execute(client, req, "\n".join(code))
    except _NotStarted:
        # A competing edit might equal our intended value. It does not belong
        # to this run when the CIW explicitly rejected the compare-and-set.
        if applying:
            _path(req).with_suffix(".skipped").touch(mode=0o600, exist_ok=False)
        raise
    switches = [k for k, pair in changes.items() if applying and _switch(k, *pair)]
    state, written = _readback(client, req, switches)
    if switches:
        observed = _policies(state)
        _check(all(k in written and observed.get(k) == written[k] for k in switches),
               "Maestro policy changed after write")
    return state


def _path(req):
    root = Path(req["root"])
    info = root.lstat()
    _check(root.is_absolute() and stat.S_ISDIR(info.st_mode) and info.st_uid == os.getuid()
           and not info.st_mode & 0o077, "Expected private Maestro run directory")
    return root / _BACKUP


def _identity(req):
    _string(req["run_id"])
    return {k: req.get(k) for k in ("run_id", "pid", "session", "boot_id", "start_ticks")}


def _backup(req, state):
    path = _path(req)
    data = json.dumps(dict(version=2, identity=_identity(req), state=state, target=req["target"])).encode()
    _check(len(data) <= _LIMIT, "Maestro policy backup too large")
    # Publish without overwriting a previous recovery record, even on a retry.
    with tempfile.NamedTemporaryFile(dir=path.parent) as temp:
        temp.write(data)
        temp.flush()
        os.fsync(temp.fileno())
        os.link(temp.name, path)
    fd = os.open(path.parent, os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def apply_policy(client, req):
    state = _execute(client, req)
    current = _decode(req, state)
    _check(current == req["before"] and current["tests"], "Maestro snapshot changed or no enabled Test")
    target = req["target"]
    changes = _plan(current, target)
    if not changes:
        return current
    if target["execution"] == "cluster" and any(_switch(k, *v) for k, v in changes.items()):
        # Setting a shared name can mutate an existing binding even before its
        # setter runs. A partial failure would have no readback for that scope.
        _check(all(p["name"] != target["policy"] for p in current["policies"]),
               "Named LBS policy already bound to part of this setup")
    _backup(req, state)
    after = _decode(req, _write(client, req, state, changes, applying=True))
    _check(all(current[k] == after[k] for k in ("design", "mode", "tests", "corners"))
           and [p["inherited"] for p in current["policies"]] == [p["inherited"] for p in after["policies"]]
           and not _plan(after, target), "Maestro policy readback mismatch")
    return after


def _settings(current):
    values = {(row["test"], row["jobType"]): row["raw"]
              for row in current["policies"] if not row["inherited"]}
    values.update({(test, "threads"): options for test, options in current["thread_options"].items()})
    return values


def _restore(client, req):
    path = _path(req)
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
        info = os.fstat(stream.fileno())
        _check(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and not info.st_mode & 0o077
               and info.st_size <= _LIMIT, "Unsafe Maestro policy backup")
        record = json.loads(stream.read(_LIMIT + 1))
    _check(record["identity"] == _identity(req), "Wrong Maestro recovery identity")
    if path.with_suffix(".skipped").is_file():
        return {"restored": True}
    legacy = "version" not in record
    _check(legacy or record["version"] == 2, "Unknown Maestro backup version")
    before = _decode(req, record["state"], legacy=legacy)
    planned = _plan(before, record["target"], legacy=legacy)
    switches = [] if legacy else [k for k, pair in planned.items() if _switch(k, *pair)]
    state, written = _readback(client, req, switches)
    current = _decode(req, state)
    _check(before["design"] == current["design"] and before["mode"] == current["mode"],
           "Maestro recovery session changed")
    actual = _settings(current)
    original = _policies(record["state"]) if switches else {}
    observed = _policies(state)
    changes = {}
    conflict = False
    for key, (old, intended) in planned.items():
        now = actual.get(key)
        if not now or (key[1] == "threads" and now[0] != old[0]):
            conflict = True
            continue
        if key in switches:
            old, now = original[key], observed[key]
            if now == old:
                continue
            # Never copy edits made on the temporary policy into the original
            # named policy. Other independently-owned scopes can still revert.
            if key not in written or now != written[key]:
                conflict = True
                continue
            changes[key] = now, old
            continue
        if key[1] != "threads":
            if now == old:
                continue
            if now[:3] != intended[:3]:
                conflict = True
                continue
        restored = now.copy()
        for i, value in enumerate(now):
            if old[i] == intended[i] or value == old[i]:
                continue
            if value == intended[i]:
                restored[i] = old[i]
            else:
                conflict = True
        if restored != now:
            changes[key] = now, restored
    if changes:
        state = _write(client, req, state, changes)
        actual = _settings(_decode(req, state))
        observed = _policies(state)
        _check(all((observed if k in switches else actual).get(k) == new for k, (_, new) in changes.items()),
               "Maestro restoration readback failed")
    if written:
        _execute(client, req, "\n".join(
            f"remprop('nsMaestroPolicyReadback {_receipt(req, k)})" for k in written))
    if conflict:
        return {"restored": False, "reason": "Maestro 设置已被修改或不可用，仅恢复仍匹配本次写入的值"}
    return {"restored": True}


def restore_policy(client, req):
    try:
        try:
            _path(req).lstat()
        except FileNotFoundError:
            # No mutation is attempted before _backup publishes the original.
            if req.get("status") == "failed" and not req.get("history") and not req.get("policy_applied"):
                return {"restored": True}
            raise
        return _restore(client, req)
    except Exception:
        # Do not leak setup contents, arbitrary paths or Bridge diagnostics.
        return {"restored": False, "retryable": True, "reason": "无法核实 Maestro 备份、会话或恢复回读，请检查当前设置"}
