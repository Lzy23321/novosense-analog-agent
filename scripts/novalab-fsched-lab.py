#!/usr/bin/python3.11 -I
"""Developer-only single-host scheduler fixture. No calls to system scheduler binaries."""
import argparse
import json
import os
from pathlib import Path
import pwd
import re
import resource
import shlex
import signal
import sqlite3
import stat
import subprocess
import sys
import tempfile
import time
from xml.etree import ElementTree as ET

HERE = Path(__file__).resolve()
LOGIN = pwd.getpwuid(os.getuid())
CLUSTER = "novalab-lab"
COMMANDS = ("sinfo", "scontrol", "fsquota", "qsub", "qstat", "squeue", "sacct", "qdel")
ACTIVE = ("PENDING", "RUNNING")
CLEAN = {"PATH": "/usr/bin:/bin", "LC_ALL": "C", "USER": LOGIN.pw_name, "HOME": LOGIN.pw_dir}


def require(ok, message):
    if not ok:
        raise ValueError(message)


def name(value):
    require(re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}", value), "invalid identifier")
    return value


def private(path, create=False):
    if create:
        path.mkdir(mode=0o700, exist_ok=True)
    info = path.lstat()
    require(stat.S_ISDIR(info.st_mode) and info.st_uid == LOGIN.pw_uid
            and stat.S_IMODE(info.st_mode) == 0o700, f"expected private real directory: {path}")
    return path


def install(path, text, mode=0o600):
    with tempfile.NamedTemporaryFile("w", dir=path.parent, delete=False) as out:
        out.write(text)
        os.fchmod(out.fileno(), mode)
    os.replace(out.name, path)


def layout(profile, create):
    root = Path("/tmp")
    for item in ["novalab-" + name(LOGIN.pw_name), "fsched-lab", name(profile)]:
        root = private(root / item, create)
    work = private(private(Path(LOGIN.pw_dir) / ".novalab-fsched-lab", create) / profile, create)
    for item in ("bin", "shared", "shared/simulation", "dsh"):
        private(root / item, create)
    return root, work


def initialize(db, root, work):
    db.executescript("""
    CREATE TABLE IF NOT EXISTS nodes (
      node TEXT PRIMARY KEY, queue TEXT, cpus INTEGER, online INTEGER DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS limits_ (
      account TEXT, queue TEXT, cpus INTEGER, PRIMARY KEY(account,queue)
    );
    CREATE TABLE IF NOT EXISTS jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, account TEXT, queue TEXT, name TEXT, slots INTEGER,
      script TEXT, cwd TEXT, log TEXT, seconds INTEGER, state TEXT DEFAULT 'PENDING',
      node TEXT, worker INTEGER, cancelled INTEGER DEFAULT 0, code INTEGER, submitted REAL, finished REAL
    );
    CREATE TABLE IF NOT EXISTS faults (account TEXT PRIMARY KEY);
    """)
    with db:
        db.execute("BEGIN IMMEDIATE")
        # Keep jobs created before start times were available, including pending jobs.
        if "started" not in {row["name"] for row in db.execute("PRAGMA table_info(jobs)")}:
            db.execute("ALTER TABLE jobs ADD COLUMN started REAL")
        if not db.execute("SELECT count(*) FROM nodes").fetchone()[0]:
            for queue, cpus, limit in [("lab32", 32, 60), ("lab96", 96, 120), ("lab256", 256, 128)]:
                resize(db, queue, 2 if cpus < 256 else 1, cpus)
                db.execute("INSERT INTO limits_ VALUES (?,?,?)", (LOGIN.pw_name, queue, limit))
    # Generated launchers work even with the Host's stripped environment and cwd=/.
    for command in COMMANDS:
        argv = [sys.executable, "-I", str(HERE), "--lab", root.name, command]
        install(root / "bin" / command, "#!/bin/sh\nexec " + shlex.join(argv) + ' "$@"\n', 0o700)
    site = dict(schema_version=1, cluster_id=CLUSTER, slurm_bin=str(root / "bin"),
                fsquota=str(root / "bin/fsquota"))
    install(root / "shared/simulation/site-config.json", json.dumps(site) + "\n")
    print(json.dumps(dict(root=str(root), work=str(work), cluster_id=CLUSTER)))


def resize(db, queue, count, cpus):
    require(0 <= count <= 512 and 1 <= cpus <= 4096 and len(queue) <= 48, "invalid node count or size")
    require(not db.execute("SELECT 1 FROM jobs WHERE queue=? AND state IN ('PENDING','RUNNING')",
                           (queue,)).fetchone(), "drain active jobs before resizing")
    db.execute("DELETE FROM nodes WHERE queue=?", (queue,))
    db.executemany("INSERT INTO nodes(node,queue,cpus) VALUES(?,?,?)",
                   [(f"{queue}-n{i:03}", queue, cpus) for i in range(1, count + 1)])
    require(db.execute("SELECT 1 FROM nodes").fetchone(), "cannot remove the last partition")


def resources(db):
    return db.execute("""SELECT n.*, COALESCE(sum(j.slots),0) AS used FROM nodes n
      LEFT JOIN jobs j ON n.node=j.node AND j.state='RUNNING' GROUP BY n.node ORDER BY n.node""").fetchall()


def quotas(db):
    return db.execute("""SELECT l.*, COALESCE(sum(j.slots),0) AS used FROM limits_ l
      LEFT JOIN jobs j ON l.account=j.account AND l.queue=j.queue AND j.state='RUNNING'
      GROUP BY l.account,l.queue ORDER BY l.account,l.queue""").fetchall()


def discover(db, command, args):
    rows = resources(db)
    queues = sorted({n["queue"] for n in rows})
    if command == "fsquota":
        require(args == ["-f", "json"], "use fsquota -f json")
        accounts = {}
        for row in quotas(db):
            accounts.setdefault(row["account"], []).append(dict(name=row["queue"], allowed=row["cpus"] > 0,
                cpu_limit=row["cpus"] or None, cpu_used=row["used"]))
        print(json.dumps([dict(account=k, uid=LOGIN.pw_uid, cluster_id=CLUSTER, partitions=v)
                          for k, v in accounts.items()]))
    elif command == "sinfo":
        parser = argparse.ArgumentParser(add_help=False)
        parser.add_argument("-h", action="store_true")
        parser.add_argument("-N", action="store_true")
        parser.add_argument("-p", choices=queues)
        parser.add_argument("-o", choices=["%P|%N|%c|%m|%f|%t|%C"])
        opts = parser.parse_args(args)
        for n in rows:
            if opts.p and opts.p != n["queue"]:
                continue
            used, size = n["used"], n["cpus"]
            idle = size-used if n["online"] else 0
            state = "down" if not n["online"] else "alloc" if not idle else "mix" if used else "idle"
            print(n["queue"] + ("*" if n["queue"] == queues[0] else ""), n["node"], size, size*4096,
                  "lab", state, f"{used}/{idle}/{size-used-idle}/{size}", sep="|")
    elif args == ["show", "config"]:
        print("ClusterName = " + CLUSTER)
    else:
        parts = [s for s in args if s != "-o"]
        require(parts[:2] == ["show", "partition"] and len(parts) in (2,3), "use scontrol show partition -o")
        for q in parts[2:] or queues:
            require(q in queues, "unknown partition")
            print(f"PartitionName={q} State=UP TotalNodes={sum(n['queue']==q for n in rows)}",
                  "AllocNodes=ALL AllowAccounts=ALL AllowGroups=ALL AllowQos=ALL MaxCPUsPerNode=UNLIMITED")


def dispatch(root):
    subprocess.Popen([sys.executable, "-I", str(HERE), "--lab", root.name, "_worker"],
                     env=CLEAN, cwd=root, start_new_session=True, stdin=subprocess.DEVNULL,
                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def submit(db, work, account, args):
    if "-terse" in args:
        sys.exit(134)
    parser = argparse.ArgumentParser(allow_abbrev=False)
    parser.add_argument("-q", required=True, type=name)
    parser.add_argument("-N", required=True, type=name)
    parser.add_argument("-wd", required=True, type=Path)
    parser.add_argument("-pe", nargs=2, default=["smp","1"])
    parser.add_argument("-l", default="h_rt=00:01:00")
    parser.add_argument("-V", action="store_true")  # never export the developer shell
    parser.add_argument("-j", choices=["y"])
    parser.add_argument("-o", type=Path)
    parser.add_argument("-b", choices=["y"])
    parser.add_argument("script")
    opts = parser.parse_args(args)
    slots = int(opts.pe[1])
    require(opts.pe[0] == "smp" and slots >= 1, "only single-node smp is supported")
    seconds = 60
    for item in opts.l.split(","):
        if re.fullmatch(r"mem_free=\d+[MG]", item):
            continue  # accepted for syntax compatibility; real process limit is independent
        require(re.fullmatch(r"h_rt=\d+:[0-5]\d:[0-5]\d", item), "expected h_rt=HH:MM:SS")
        h, m, s = map(int, item[5:].split(":"))
        seconds = h*3600 + m*60 + s
        require(1 <= seconds <= 300, "wall time must be 1..300 seconds")
    cwd = opts.wd.resolve(strict=True)
    require(cwd.is_dir() and cwd.is_relative_to(work), "job must run inside this lab's work directory")
    argv = shlex.split(opts.script) if opts.b else [opts.script]
    if opts.b:
        require(len(argv) == 2 and argv[0] == "/bin/bash", "use -b y '/bin/bash script.sh'")
    script = (cwd / argv[-1]).resolve(strict=True)
    require(script.is_relative_to(cwd) and script.is_file(), "expected local job script")
    log = (cwd / (opts.o or (opts.N + ".log"))).resolve()
    require(log.is_relative_to(cwd) and not log.exists(), "expected a new job log inside the working directory")
    limit = db.execute("SELECT cpus FROM limits_ WHERE account=? AND queue=?", (account, opts.q)).fetchone()
    require(limit and limit[0] >= slots, "account not allowed or CPU quota exceeded")
    require(db.execute("SELECT 1 FROM nodes WHERE queue=? AND cpus>=?", (opts.q,slots)).fetchone(),
            "no node can satisfy requested slots")
    job = db.execute("""INSERT INTO jobs(account,queue,name,slots,script,cwd,log,seconds,submitted)
                        VALUES(?,?,?,?,?,?,?,?,?)""",
                     (account, opts.q, opts.N, slots, str(script), str(cwd), str(log), seconds,time.time()))
    lost = db.execute("DELETE FROM faults WHERE account=?", (account,)).rowcount
    return job.lastrowid, opts.N, lost


def claim(db):
    with db:
        db.execute("BEGIN IMMEDIATE")
        active = {j[0] for j in db.execute("SELECT worker FROM jobs WHERE state='RUNNING'")}
        if len(active) >= 2:
            return None
        nodes = resources(db)
        left = {(r["account"],r["queue"]):r["cpus"]-r["used"] for r in quotas(db)}
        for job in db.execute("SELECT * FROM jobs WHERE state='PENDING' ORDER BY id"):
            if left.get((job["account"],job["queue"]),0) < job["slots"]:
                continue
            for n in nodes:
                if n["queue"] == job["queue"] and n["online"] and n["cpus"]-n["used"] >= job["slots"]:
                    db.execute("UPDATE jobs SET state='RUNNING',node=?,worker=?,started=? WHERE id=?",
                               (n["node"],os.getpid(),time.time(),job["id"]))
                    return dict(job, node=n["node"])
    return None


def run_job(db, job):
    # Logical slots never increase physical limits. This is for trusted local
    # scripts only: CPU affinity and RLIMIT_AS are not a security sandbox.
    def constrain():
        cpus = sorted(os.sched_getaffinity(0))
        os.sched_setaffinity(0, {cpus[job["id"] % len(cpus)]})
        resource.setrlimit(resource.RLIMIT_AS, (4 << 30, 4 << 30))
        resource.setrlimit(resource.RLIMIT_CORE, (0,0))

    jid = job["id"]
    env = dict(CLEAN, JOB_ID=str(jid), NSLOTS=str(job["slots"]), QUEUE=job["queue"],
               SLURM_JOB_ID=str(jid), SLURM_JOB_PARTITION=job["queue"], SLURMD_NODENAME=job["node"],
               OMP_NUM_THREADS="1", OPENBLAS_NUM_THREADS="1")
    def cancelled():
        return db.execute("SELECT cancelled FROM jobs WHERE id=?", (jid,)).fetchone()[0]

    if cancelled():
        return "CANCELLED+", 143
    with open(job["log"], "xb") as log:
        child = subprocess.Popen(["/bin/bash", job["script"]], cwd=job["cwd"], env=env,
                                 start_new_session=True, preexec_fn=constrain,
                                 stdout=log, stderr=subprocess.STDOUT)
        try:
            end = time.monotonic() + job["seconds"]
            while child.poll() is None:
                if cancelled():
                    return "CANCELLED+",143
                if time.monotonic() >= end:
                    return "TIMEOUT",124
                time.sleep(0.05)
            return ("COMPLETED" if child.returncode == 0 else "FAILED",
                    child.returncode if child.returncode >= 0 else 128-child.returncode)
        finally:
            try:
                os.killpg(child.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            child.wait()


def worker(db):
    while job := claim(db):
        try:
            state, code = run_job(db, job)
        except (OSError, subprocess.SubprocessError):
            state, code = "FAILED", 126
        with db:
            db.execute("""UPDATE jobs SET state=CASE WHEN cancelled THEN 'CANCELLED+' ELSE ? END,
                          code=CASE WHEN cancelled THEN 143 ELSE ? END, finished=? WHERE id=?""",
                       (state,code,time.time(),job["id"]))


SLURM_TIME = "%Y-%m-%dT%H:%M:%S"


def timestamp(value):
    return time.strftime(SLURM_TIME, time.localtime(value)) if value is not None else "Unknown"


def report(db, account, command, args):
    jobs = list(db.execute("SELECT * FROM jobs WHERE account=? ORDER BY id", (account,)))
    if command == "jobs":
        print(json.dumps([dict(j) for j in jobs]))
        return
    if command == "sacct":
        parser = argparse.ArgumentParser(allow_abbrev=False)
        parser.add_argument("-j", type=int)
        parser.add_argument("-X", action="store_true")  # lab only stores allocations
        parser.add_argument("-D", action="store_true")  # lab never recycles IDs
        parser.add_argument("--local", action="store_true")  # one cluster per profile
        parser.add_argument("-u", choices=[account])
        parser.add_argument("-S", type=lambda s: time.mktime(time.strptime(s, SLURM_TIME)))
        parser.add_argument("--name", type=lambda s: set(s.split(",")))
        parser.add_argument("-n", action="store_true")
        parser.add_argument("-P", action="store_true")
        parser.add_argument("-o", "--format", default="JobID,State,ExitCode")
        fields = parser.parse_args(args)
        keys = fields.format.lower().split(",")
        if not fields.n:
            print(fields.format.replace(",", "|"))
        for job in jobs:
            if fields.j is not None and job["id"] != fields.j:
                continue
            if fields.name is not None and job["name"] not in fields.name:
                continue
            if fields.S is not None and job["finished"] is not None and job["finished"] < fields.S:
                continue
            data = dict(jobid=job["id"],jobidraw=job["id"],jobname=job["name"],state=job["state"],
                        exitcode=f"{job['code'] or 0}:0",partition=job["queue"],nodelist=job["node"] or "",
                        alloccpus=job["slots"],user=account,uid=LOGIN.pw_uid,cluster=CLUSTER,
                        submit=timestamp(job["submitted"]),start=timestamp(job["started"]),
                        end=timestamp(job["finished"]))
            print("|".join(str(data[k]) for k in keys))
        return
    if command == "squeue":
        parser = argparse.ArgumentParser(add_help=False, allow_abbrev=False)
        parser.add_argument("-h", action="store_true")
        parser.add_argument("--local", action="store_true")  # one cluster per profile
        parser.add_argument("-u", choices=[account])
        parser.add_argument("-o", choices=["%i|%j|%u|%U|%P|%V|%T|%S"])
        opts = parser.parse_args(args)
        if opts.o:
            require(opts.h, "use -h for formatted squeue queries")
            for job in jobs:
                if job["state"] in ACTIVE:
                    print(job["id"], job["name"], account, LOGIN.pw_uid, job["queue"],
                          timestamp(job["submitted"]), job["state"], timestamp(job["started"]), sep="|")
            return
    else:
        require(args in ([], ["-xml"]), "unsupported query")
    xml = ET.Element("job_info")
    running, pending = ET.SubElement(xml,"queue_info"), ET.SubElement(xml,"job_info")
    for job in jobs:
        if job["state"] not in ACTIVE:
            continue
        active = job["state"] == "RUNNING"
        if args == ["-xml"]:
            row = ET.SubElement(running if active else pending, "job_list", state="running" if active else "pending")
            for key,value in dict(JB_job_number=job["id"], JB_name=job["name"],JB_owner=account,
                                  state="r" if active else "qw", slots=job["slots"],queue_name=job["queue"]).items():
                ET.SubElement(row,key).text = str(value)
        else:
            print(job["id"], job["queue"], job["name"], account, job["state"], job["node"] or "-")
    if args == ["-xml"]:
        print(ET.tostring(xml, encoding="unicode"))


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--lab", type=name, default="default")
    parser.add_argument("--as", dest="account", type=name, default=LOGIN.pw_name, help="virtual account")
    parser.add_argument("command", choices=(*COMMANDS, "init","admin","resize","quota","node","lose-next",
                                           "jobs","resume","_worker"))
    parser.add_argument("args", nargs=argparse.REMAINDER,
                        help="resize QUEUE COUNT CPUS | quota QUEUE CPUS | node NAME up|down | admin discover|refresh|status")
    opts = parser.parse_args()
    cmd, args, account = opts.command, opts.args, opts.account
    root, work = layout(opts.lab, cmd == "init")
    state = root / "scheduler.sqlite"
    if os.path.lexists(state):
        info = state.lstat()
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_uid == LOGIN.pw_uid
                and stat.S_IMODE(info.st_mode) == 0o600, "unsafe database")
    else:
        require(cmd == "init", "run init first")
    if cmd == "admin":
        require(args in (["discover"],["refresh"],["status"]), "admin discover|refresh|status")
        admin = HERE.with_name("cluster-admin.py")
        os.execve(sys.executable, [sys.executable,"-I",str(admin),*args],
                  dict(CLEAN, NOVOSENSE_SIMULATION_DIR=str(root/"shared/simulation")))
    db = sqlite3.connect(state, timeout=5)
    db.row_factory = sqlite3.Row
    try:
        if cmd == "init":
            initialize(db,root,work)
        elif cmd == "_worker":
            worker(db)
        elif cmd in ("sinfo","scontrol","fsquota"):
            discover(db,cmd,args)
        elif cmd in ("qstat","sacct","squeue","jobs"):
            report(db,account,cmd,args)
        else:
            with db:
                db.execute("BEGIN IMMEDIATE")
                if cmd == "resize":
                    queue, count, cpus = args
                    resize(db,name(queue),int(count),int(cpus))
                elif cmd == "quota":
                    queue, count = args
                    require(0 <= int(count) <= 65536, "invalid quota")
                    db.execute("INSERT OR REPLACE INTO limits_ VALUES(?,?,?)",(account,name(queue),int(count)))
                elif cmd == "node":
                    node, value = args
                    require(value in ("up","down"), "expected up or down")
                    require(db.execute("UPDATE nodes SET online=? WHERE node=?",(value=="up",node)).rowcount,
                            "unknown node")
                elif cmd == "lose-next":
                    db.execute("INSERT OR IGNORE INTO faults VALUES(?)", (account,))
                    return
                elif cmd == "qsub":
                    jid, title, lost = submit(db,work,account,args)
                elif cmd == "qdel":
                    ident, = args
                    job = db.execute("SELECT state FROM jobs WHERE id=? AND account=?",(int(ident),account)).fetchone()
                    require(job and job[0] in ACTIVE, "no active job for this account")
                    if job[0] == "RUNNING":
                        db.execute("UPDATE jobs SET cancelled=1 WHERE id=?", (int(ident),))
                    else:
                        db.execute("UPDATE jobs SET state='CANCELLED+',code=143,finished=? WHERE id=?",
                                   (time.time(),int(ident)))
            # Commit before dispatch and before acknowledging submission.
            dispatch(root)
            if cmd == "qsub":
                if lost:
                    sys.exit(75)
                print(f'Your job {jid} ("{title}") has been submitted')
    finally:
        db.close()


if __name__ == "__main__":
    try:
        main()
    except (ValueError, KeyError, OSError, sqlite3.Error) as exc:
        sys.exit(f"local fsched lab: {exc}")
