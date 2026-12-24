"""One local Maestro operation per isolated Python process. No retry of a start."""
import json
import os
from pathlib import Path
import pwd
import re
import stat
import sys

TIMEOUT = 10


class Refused(Exception):
    """Only constant, public diagnostics may cross the process boundary."""


def require(condition, message):
    if not condition:
        raise Refused(message)


def private_dir(path):
    info = path.lstat()
    require(stat.S_ISDIR(info.st_mode) and info.st_uid == os.getuid() and not info.st_mode & 0o077,
            "Maestro 目录必须是本人私有目录")


def check_file(path):
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and info.st_nlink == 1
            and info.st_size <= 4 * 1024 * 1024, "Maestro 文件身份或大小异常")


def check_process(req):
    proc = Path("/proc") / str(req["pid"])
    fields = (proc / "stat").read_bytes().rsplit(b") ", 1)[1].split()
    require(proc.stat().st_uid == os.getuid() and fields[0] not in (b"Z", b"X")
            and int(fields[19]) == req["start_ticks"]
            and Path("/proc/sys/kernel/random/boot_id").read_text().strip() == req["boot_id"],
            "Virtuoso 进程身份已变化")


def local_client(req):
    check_process(req)
    from virtuoso_bridge import VirtuosoClient

    return VirtuosoClient.local(host="127.0.0.1", port=req["port"], timeout=TIMEOUT)


def verify_session(client, req):
    from virtuoso_bridge.virtuoso.skill_output import is_single_complete_skill_list, parse_sexpr

    guard = client.dialogs.enable_guard(pid=req["pid"], local_gui=True, protect_inflight=True, timeout=TIMEOUT)
    require(guard.status == "clear" and guard.target.pid == req["pid"], "无法确认目标 CIW 或有对话框阻塞")
    probe = client.execute_skill('list(ipcGetPid() getVersion(t) cdsGetInstPath() getShellEnvVar("TMPDIR"))',
                                 timeout=TIMEOUT, retry_connect=False)
    require(probe.ok and not probe.errors and is_single_complete_skill_list(probe.output)
            and len(info := parse_sexpr(probe.output)) == 4
            and info[:3] == [str(req["pid"]), req["version"], req["installRoot"]],
            "Virtuoso 实例、版本或安装路径不匹配")
    if req["action"] in ("snapshot", "apply", "submit") and req.get("mode") == "LSCS":
        require(info[3] in (None, "", "/tmp", "/tmp/"),
                "LSCS 可能删除自定义 TMPDIR 的上级目录，请使用默认临时环境启动新实例")
    tags = {"IC" + s.replace(".", "") for s in re.findall(
        r"\bIC(6\.\d\.\d|\d{2}\.\d|\d{3})\b", req["version"], re.I)}
    require(tags == {req["ic"]}, "无法核对 IC 版本")
    state = client.maestro.get_session_state(session=req["session"], timeout=TIMEOUT)
    design = [state.lib, state.cell, state.view]
    require(state.context == "gui" and state.access == "editing" and state.session == req["session"]
            and all(design) and design == req.get("design", design), "Maestro 会话、编辑状态或设计不匹配")
    check_process(req)
    return design


def valid_history(name):
    return (isinstance(name, str) and name.strip() == name and name not in ("nil", "t")
            and bool(re.fullmatch(r"[ -~]{1,256}", name)))


def submit(client, req, design, local, work):
    from maestro_policy import snapshot
    from virtuoso_bridge.virtuoso.maestro import MaestroJobManager, MaestroJobSubmissionError

    # One private namespace per run. An earlier attempt, even an interrupted
    # one, must never be replaced by a second start.
    local.mkdir()
    work.mkdir()
    actual = snapshot(client, req)
    if actual["design"] != design or actual != req["before"]:
        return {"state": "failed", "reason": "Maestro 提交前快照已变化，未启动"}
    check_process(req)
    with MaestroJobManager.from_client(client, local_gui=True, local_root=local, local_work_root=work) as jobs:
        # Only the worker or the recovering Host can claim the ticket.
        root = Path(req["root"])
        os.rename(root / "ready", root / "submission-started")
        try:
            job = jobs.submit(session=req["session"], run_id=req["bridge_run_id"], timeout=120)
        except MaestroJobSubmissionError as exc:
            if exc.state == "failed":
                return {"state": "failed", "reason": "Bridge 确认仿真未启动"}
            return {"state": "unknown", "reason": "提交回执未核实，请按原编号核对"}
        require(job.session == req["session"] and job.virtuoso_pid == req["pid"]
                and job.process_start == f"linux:{req['start_ticks']}" and valid_history(job.history)
                and job_design(job) == design, "提交回执身份异常，请按原编号核对")
        return {"state": "running", "history": job.history}


def job_design(job):
    return [job.target.get(k) for k in ("library", "cell", "view")]


def observe(jobs, req, local, work):
    run_id = req["bridge_run_id"]
    private_dir(local)
    private_dir(work)
    require(list(local.iterdir()) == [local / run_id], "无法唯一定位 Maestro 清单")
    private_dir(local / run_id)
    check_file(local / run_id / "manifest.json")
    job = jobs.load(run_id)
    require(job.endpoint.account == pwd.getpwuid(os.getuid()).pw_name and job.session == req["session"]
            and job.run_id == run_id and job.transport == "local", "Maestro 清单身份不匹配")
    folder = work / "jobs" / run_id
    require(Path(job.work_dir) == folder, "Maestro 回调目录不匹配")
    for path in (work / "jobs", folder):
        if os.path.lexists(path):
            private_dir(path)
    for name in ("completed", "virtuoso.pid", "virtuoso.process_start", "events.log", "manifest.json"):
        if os.path.lexists(folder / name):
            check_file(folder / name)
    # status also authenticates the local host, account and work namespace.
    status = jobs.status(job)
    if job.virtuoso_pid is None:
        # A preflight can lose its receipt before Bridge records the CIW.
        require(job.history is None and status.state in ("failed", "unknown")
                and job.request_evidence.get("simulation_start_sent") is False,
                "Maestro 清单缺少进程身份")
    else:
        design = job_design(job)
        require(job.virtuoso_pid == req["pid"] and job.process_start == f"linux:{req['start_ticks']}"
                and all(design) and design == req.get("design", design),
                "Maestro 作业实例或设计不匹配")
    require((job.history is None or (valid_history(job.history) and status.state != "failed"))
            and req.get("history") in (None, job.history), "Maestro History 与清单不匹配")
    return job, status


def reconcile(jobs, job, req):
    handle = job.request_handle
    evidence = job.request_evidence
    require(handle.virtuoso_pid == req["pid"] and handle.model_dump() == evidence.get("request_handle")
            and evidence.get("maestro_phase") in ("session_state", "callback_setup", "simulation_start"),
            "原始 Maestro 回执句柄无法核实")
    for path in (job.local_dir, Path(job.work_dir)):
        require(not os.path.lexists(path / "manifest.json.tmp"), "Maestro 清单正在写入")
    # A blocked CIW cannot answer SKILL. Bridge verifies the original daemon
    # instance, request id and PID using only its authenticated receipt API.
    with local_client(req) as client:
        jobs.reconcile(job, client=client, local_gui=True, timeout=TIMEOUT)


def manage(req, local, work):
    from virtuoso_bridge.virtuoso.maestro import MaestroJobManager

    action = req["action"]
    with MaestroJobManager.local(local_root=local, work_root=work) as jobs:
        job, status = observe(jobs, req, local, work)
        if (action == "reconcile" and status.state != "failed"
                and job.request_handle is not None and job.history is None):
            reconcile(jobs, job, req)
            job, status = observe(jobs, req, local, work)
        state = status.state if status.state in ("running", "completed", "failed") else "unknown"
        if state == "running" and Path("/proc/sys/kernel/random/boot_id").read_text().strip() != req["boot_id"]:
            state = "unknown"
        # Never promote a callback's numeric run reference to a History name.
        result = {"state": state, "history": job.history}
        if action == "logs":
            # Never echo arbitrary text, diagnostics or SKILL from a modified log.
            events = {"reconciled unknown", "reconciled not-started",
                      "reconciled preflight session_state; simulation not started",
                      "reconciled preflight callback_setup; simulation not started"}
            if job.history:
                events.update(("submitted " + job.history, "reconciled " + job.history))
            result["log"] = "\n".join(
                line for line in jobs.log(job, lines=80).splitlines()
                if line in events or re.fullmatch(r"completed [0-9TZ:-]{20}", line)
            )[-8192:]
        if action not in ("cancel", "result", "offline", "progress"):
            return result

        require(valid_history(req.get("history")) and req["history"] == job.history,
                "必须指定清单中唯一的 History")
        if action == "offline":
            require(state == "completed", "尚未核实 History 已结束")
            from maestro_results import collect
            return collect(None, req)
        if action == "cancel":
            check_process(req)
            require(re.fullmatch(r"IC(?:23[1-9]|2[4-6]\d)", req["ic"]), "当前 IC 版本不支持精确停止")
            if state != "running":
                return result
        with local_client(req) as client:
            design = verify_session(client, req)
            require(design == job_design(job), "当前设计与作业清单不匹配")
            if action == "progress":
                from virtuoso_bridge.virtuoso.ops import q
                code = (f"when(ipcGetPid()=={req['pid']} && isCallable('axlGetRunStatus) "
                        f"axlGetRunStatus({q(job.session)} ?historyName {q(job.history)}))")
                reply = client.execute_skill(code, timeout=TIMEOUT, retry_connect=False)
                match = re.fullmatch(r"\(\s*(\d+)\s+(\d+)\s*\)", reply.output.strip())
                require(reply.ok and not reply.errors and match, "当前 History 无有效进度")
                done, total = map(int, match.groups())
                require(0 <= done <= total, "当前 History 进度无效")
                return {"completed": done, "total": total}
            if action == "result":
                from maestro_results import collect
                return collect(client, req)
            return cancel(client, jobs, job, req, local, work)


def cancel(client, jobs, job, req, local, work):
    from virtuoso_bridge.virtuoso.ops import q

    exact = client.maestro.get_history(job.history, session=job.session, timeout=TIMEOUT)
    current, status = observe(jobs, req, local, work)
    require(exact.name == job.history and current == job and status.state == "running",
            "取消前无法唯一核实运行中的 History")
    check_process(req)
    session = q(job.session)
    code = (f"when(ipcGetPid()=={req['pid']} && member({session} maeGetSessions()) "
            f"&& isCallable('maeStopSimulation) "
            f"maeStopSimulation(?historyName list({q(job.history)}) ?session {session}))")
    reply = client.execute_skill(code, timeout=TIMEOUT, retry_connect=False)
    if reply.ok and not reply.errors and reply.output.strip() == "t":
        return {"state": "cancelling", "history": job.history}
    return {"state": "unknown", "history": job.history, "reason": "停止请求未获确认"}


def run(req):
    action = req["action"]
    root = Path(req["root"])
    require(root.is_absolute() and root.resolve(strict=True) == root, "Maestro 目录路径异常")
    private_dir(root)
    require(type(req["pid"]) is int and req["pid"] > 0 and type(req["port"]) is int and 1024 <= req["port"] <= 65535
            and type(req["start_ticks"]) is int and req["start_ticks"] >= 0
            and req["instance_id"] in (f"{kind}-{req['pid']}-{req['start_ticks']}" for kind in ("gui", "managed_xvfb"))
            and re.fullmatch(r"[A-Za-z0-9_.-]{1,128}", req["session"]), "无效的 Maestro 实例或会话")
    local, work = root / "manifests", root / "work"
    if action in ("submit", "status", "logs", "reconcile", "cancel", "result", "offline", "progress"):
        require(re.fullmatch(r"[0-9]{8}T[0-9]{6}Z-[a-f0-9]{16}", req["run_id"])
                and req["bridge_run_id"] == req["run_id"].lower(), "无效的 Maestro 作业编号")
        if action != "submit":
            return manage(req, local, work)
    require(action in ("snapshot", "apply", "restore", "submit"), "无效的 Maestro 操作")
    with local_client(req) as client:
        design = verify_session(client, req)
        if action == "submit":
            return submit(client, req, design, local, work)
        import maestro_policy
        if action == "snapshot":
            data = maestro_policy.snapshot(client, req)
            require(data["design"] == design, "Maestro 快照设计不匹配")
            return data
        if action == "apply":
            return maestro_policy.apply_policy(client, req)
        return maestro_policy.restore_policy(client, req)


def main():
    os.umask(0o077)
    os.environ.pop("VB_ALLOW_UNAUTHENTICATED_DAEMON", None)
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    # Keep library diagnostics, native writes and exception text off both
    # protocol streams. A Bridge error can contain credentials or raw SKILL.
    out, err = os.dup(1), os.dup(2)
    with open(os.devnull, "w") as sink:
        os.dup2(sink.fileno(), 1)
        os.dup2(sink.fileno(), 2)
    try:
        request = Path(sys.argv[1])
        check_file(request)
        answer = run(json.loads(request.read_bytes()))
        line = json.dumps(answer, ensure_ascii=True, allow_nan=False, separators=(",", ":"))
    except Exception as exc:
        message = str(exc) if isinstance(exc, Refused) else "Maestro 操作异常，请核对实例、会话和原作业记录"
        os.write(err, (message + "\n").encode())
        return 1
    with os.fdopen(out, "w", encoding="ascii") as stream:
        print(line, file=stream)
    return 0


if __name__ == "__main__":
    sys.exit(main())
