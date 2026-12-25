"""Publish the shared, static Slurm topology from the site-locked launcher."""
import hashlib
import json
import os
import re
import selectors
import signal
import socket
import stat
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

CONFIG = "site-config.json"
SNAPSHOT = "cluster-topology.json"
FORMAT = "%P|%N|%c|%m|%f|%t|%C"
LIMIT = 8 * 1024 * 1024
TTL = timedelta(days=7)


def require(ok, message):
    if not ok:
        raise ValueError(message)


def query(argv, seconds=10):
    """Bound bytes and elapsed time, including descendants holding the pipe."""
    name = Path(argv[0]).name
    end = time.monotonic() + seconds
    data = bytearray()
    with subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, start_new_session=True, cwd="/",
                          env={"PATH": "/usr/bin:/bin", "LC_ALL": "C"}) as proc:
        try:
            with selectors.DefaultSelector() as poll:
                poll.register(proc.stdout, selectors.EVENT_READ)
                while True:
                    left = end - time.monotonic()
                    if left <= 0 or not poll.select(left):
                        raise TimeoutError(f"{name} timed out")
                    chunk = os.read(proc.stdout.fileno(), 65536)
                    if not chunk:
                        break
                    data.extend(chunk)
                    require(len(data) <= LIMIT, f"{name} output too large")
            require(proc.wait(timeout=end - time.monotonic()) == 0, f"{name} failed")
        except BaseException:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            raise
    return data.decode("utf-8")


def nss_id(value):
    require(re.fullmatch(r"[0-9]{1,10}", value) and int(value) < 0xffffffff, "invalid NSS ID")
    return int(value)


def administrators(shared):
    users = set(re.split(r"[\s,]+", os.getenv("NOVOSENSE_ADMIN_USERS", ""))) - {""}
    group = os.getenv("NOVOSENSE_ADMIN_GROUP", "")
    actor = os.geteuid()
    if not users and not group:
        require(shared.lstat().st_uid == actor, "only the shared directory owner may administer")
        return {actor}, None
    require(users and all(re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_.$-]{0,127}", u) for u in users),
            "invalid NOVOSENSE_ADMIN_USERS")
    gid, members = None, users
    if group:
        # Same primary + supplementary NSS membership policy as deploy-base.sh.
        require(re.fullmatch(r"[A-Za-z_][A-Za-z0-9._-]*", group)
                and group not in {"root", "users", "staff", "analog"}, "unsafe administrator group")
        name, _, number, raw = query(["/usr/bin/getent", "group", group], 5).rstrip("\n").split(":")
        gid = nss_id(number)
        require(name == group and gid and gid in {os.getegid(), *os.getgroups()},
                "not in the administrator group")
        members = set(raw.split(",")) if raw else set()
    ids, others = {}, set()
    for row in query(["/usr/bin/getent", "passwd"], 5).splitlines():
        user, _, number, primary, _, _, _ = row.split(":")
        uid = nss_id(number)
        require(user, "invalid NSS user")
        if group and nss_id(primary) == gid:
            members.add(user)
        if user in users:
            require(user not in ids, "duplicate NSS administrator")
            ids[user] = uid
        else:
            others.add(uid)
    allowed = set(ids.values())
    require(len(allowed) == len(users) and not allowed & others and members <= users
            and actor in {ids[u] for u in members}, "unsafe NSS administrator membership")
    return allowed, gid


def absolute(value):
    require(isinstance(value, str) and value.startswith("/") and value.isprintable()
            and not value.startswith("//") and ".." not in value.split("/")
            and Path(value).name and str(Path(value)) == value, "expected absolute site path")
    return Path(value)


class Site:
    def __init__(self):
        self.root = absolute(os.getenv("NOVOSENSE_SIMULATION_DIR"))
        self.owners, self.group = administrators(self.root.parent)
        self.check_path(self.root)
        self.check(self.root.parent, self.root.parent.lstat())
        self.check(self.root, self.root.lstat())

    def check(self, path, info, *, directory=True, managed=True):
        valid = stat.S_ISDIR(info.st_mode) if directory else (
            stat.S_ISREG(info.st_mode) and info.st_nlink == 1)
        require(valid, f"unsafe type or link: {path}")
        require(info.st_uid in self.owners or (not managed and info.st_uid == 0),
                f"untrusted owner: {path}")
        if not managed and directory and info.st_uid == 0 and info.st_mode & stat.S_ISVTX:
            return  # e.g. root-owned /tmp
        require(not info.st_mode & 0o002 and (not info.st_mode & 0o020 or info.st_gid == 0 or info.st_gid == self.group),
                f"unsafe write permissions: {path}")
        if managed and self.group is not None:
            require(info.st_gid == self.group and (not directory or info.st_mode & stat.S_ISGID),
                    f"invalid administrator group or SGID: {path}")

    def check_software_mode(self, path, info, *, directory, under_sticky_world):
        if under_sticky_world:
            require(info.st_uid == 0 or info.st_uid in self.owners, f"untrusted owner: {path}")
        if directory and info.st_uid == 0 and (info.st_mode & 0o1002) == 0o1002:
            return
        require(not info.st_mode & 0o002 and (not info.st_mode & 0o020 or info.st_gid == 0 or info.st_gid == self.group),
                f"unsafe write permissions: {path}")

    def check_software_path(self, path):
        raw = str(path)
        require(os.path.isabs(raw) and raw != "/", f"unsafe type or link: {path}")
        self.check_software_mode("/", os.lstat("/"), directory=True, under_sticky_world=False)
        ancestors = [("/", False)]
        pending = [s for s in raw.split("/") if s]
        hops = 0
        verified_leaf = False
        while pending:
            seg = pending.pop(0)
            verified_leaf = False
            if seg == ".":
                continue
            if seg == "..":
                if len(ancestors) > 1:
                    ancestors.pop()
                continue
            parent_path, parent_sticky = ancestors[-1]
            nxt = f"/{seg}" if parent_path == "/" else f"{parent_path}/{seg}"
            info = os.lstat(nxt)
            if stat.S_ISLNK(info.st_mode):
                if parent_sticky:
                    require(info.st_uid == 0 or info.st_uid in self.owners, f"untrusted owner: {nxt}")
                hops += 1
                require(hops <= 16, f"unsafe type or link: {nxt}")
                link = os.readlink(nxt)
                require(bool(link), f"unsafe type or link: {nxt}")
                if link.startswith("/"):
                    ancestors = [("/", False)]
                pending = [s for s in link.split("/") if s] + pending
                continue
            leaf = not pending
            valid = stat.S_ISREG(info.st_mode) if leaf else stat.S_ISDIR(info.st_mode)
            require(valid, f"unsafe type or link: {nxt}")
            self.check_software_mode(nxt, info, directory=not leaf, under_sticky_world=parent_sticky)
            if leaf:
                require(os.access(nxt, os.X_OK), f"not executable: {nxt}")
                verified_leaf = True
            else:
                ancestors.append((nxt, info.st_uid == 0 and (info.st_mode & 0o1002) == 0o1002))
        require(verified_leaf, f"unsafe type or link: {path}")

    def check_path(self, path, executable=False):
        if executable:
            self.check_software_path(path)
            return
        for parent in reversed(path.parents):
            self.check(parent, parent.lstat(), managed=False)
        self.check(path, path.lstat(), directory=True, managed=False)

    def read(self, name, limit=LIMIT):
        path = self.root / name
        try:
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        except FileNotFoundError:
            if name == SNAPSHOT:
                return None, None
            raise
        with os.fdopen(fd, "rb") as source:
            self.check(path, os.fstat(fd), directory=False)
            raw = source.read(limit + 1)
        require(len(raw) <= limit, f"{name} too large")
        obj = json.loads(raw.decode("utf-8"), object_pairs_hook=unique_keys)
        require(isinstance(obj, dict) and type(obj.get("schema_version")) is int
                and obj["schema_version"] == 1, f"unsupported {name} schema_version")
        return obj, raw

    def write(self, path, data):
        require(len(data) <= LIMIT, "snapshot too large")
        fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=".topology-")
        try:
            with os.fdopen(fd, "wb") as out:
                out.write(data)
                out.flush()
                os.fchmod(fd, 0o664 if self.group else 0o644)
                self.check(tmp, os.fstat(fd), directory=False)
                os.fsync(fd)
            os.replace(tmp, path)
        finally:
            Path(tmp).unlink(missing_ok=True)

    def publish(self, old, raw, snapshot):
        data = (json.dumps(snapshot, ensure_ascii=False, separators=(",", ":")) + "\n").encode()
        history = self.root / "history"
        if old:
            try:
                history.mkdir()
            except FileExistsError:
                pass
            else:
                history.chmod(0o2775 if self.group else 0o755)
        if os.path.lexists(history):
            self.check(history, history.lstat())
        if old:
            # A retry after a failed replacement can reuse the identical archive.
            archive = history / f"cluster-topology-{old['revision']}.json"
            if os.path.lexists(archive):
                require(self.read(archive)[1] == raw, "conflicting history revision")
            else:
                self.write(archive, raw)
        require(self.read(SNAPSHOT)[1] == raw, "snapshot changed during discovery")
        self.write(self.root / SNAPSHOT, data)


def unique_keys(pairs):
    obj = dict(pairs)
    require(len(obj) == len(pairs), "duplicate JSON key")
    return obj


def identifier(value):
    require(isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}", value),
            "invalid cluster, partition or node name")
    return value


def positive(number):
    require(type(number) is int and 0 < number < 2**53, "invalid positive integer")
    return number


def partitions(rows):
    groups, inventory = {}, {}
    for partition, node in rows:
        identifier(partition)
        require(isinstance(node, dict) and set(node) == {"name", "cpus", "memory_mb", "features"},
                "invalid node")
        name = identifier(node["name"])
        positive(node["cpus"])
        positive(node["memory_mb"])
        features = node["features"]
        require(isinstance(features, str) and features.isprintable() and "|" not in features,
                "invalid node features")
        require(inventory.setdefault(name, node) == node, "conflicting node records")
        groups.setdefault(partition, {})[name] = node
    require(groups, "empty topology")
    result = []
    for partition, group in sorted(groups.items()):
        nodes = [group[k] for k in sorted(group)]
        lines = "\n".join("{name}|{cpus}|{memory_mb}|{features}".format_map(n) for n in nodes)
        result.append(dict(name=partition, nodes=nodes, fingerprint=hashlib.sha256(lines.encode()).hexdigest()))
    return result


def sinfo_rows(output):
    for row in output.splitlines():
        fields = row.split("|")
        require(len(fields) == 7, "invalid sinfo column count")
        partition, name, cpus, memory, features, _, _ = fields
        require(re.fullmatch("[0-9]+", cpus) and re.fullmatch("[0-9]+", memory),
                "invalid sinfo resources")
        yield partition.removesuffix("*"), dict(name=name, cpus=int(cpus), memory_mb=int(memory),
                                                features=features)


def validate(old, cluster):
    require(old["cluster_id"] == cluster, "snapshot cluster_id mismatch")
    positive(old["revision"])
    identifier(old["source_host"])
    groups = old["partitions"]
    require(isinstance(groups, list) and all(isinstance(p, dict) and isinstance(p["nodes"], list)
                                           for p in groups), "invalid partitions")
    require(groups == partitions((p["name"], n) for p in groups for n in p["nodes"]),
            "invalid partition fingerprint or membership")
    require(isinstance(old["updated_at"], str) and old["updated_at"].endswith("Z")
            and "T" in old["updated_at"], "invalid UTC updated_at")
    stamp = datetime.fromisoformat(old["updated_at"])
    require(stamp.utcoffset() == timedelta(0) and stamp <= datetime.now(timezone.utc),
            "invalid UTC updated_at")
    return "expired" if datetime.now(timezone.utc) - stamp >= TTL else "fresh"


def members(groups):
    return {(p["name"], node["name"]) for p in groups for node in p["nodes"]}


def confirm_shrink(control, groups):
    # A short sinfo read must not retire a partition. Cross-check with a
    # separate scheduler view before accepting removals or renames.
    totals = {}
    for line in query([control, "show", "partition", "-o"]).splitlines():
        names = re.findall(r"(?:^|\s)PartitionName=(\S+)", line)
        counts = re.findall(r"(?:^|\s)TotalNodes=([0-9]+)(?=\s|$)", line)
        require(len(names) == len(counts) == 1 and names[0] not in totals, "invalid partition counts")
        totals[names[0]] = int(counts[0])
    require(totals == {p["name"]: len(p["nodes"]) for p in groups}, "unconfirmed loss of partition members")


def main(action):
    site = Site()
    with socket.socket(socket.AF_UNIX) as lock:
        if action != "status":
            require(site.group is not None or site.root.lstat().st_uid == os.geteuid(),
                    "only the simulation owner can publish without an administrator group")
            # Serialize publishers on this host without putting a lock file on NFS.
            lock.bind(b"\0novalab-topology-" + hashlib.sha256(os.fsencode(site.root)).digest())
        config, original = site.read(CONFIG, 65536)
        cluster = identifier(config["cluster_id"])
        directory = absolute(config["slurm_bin"])
        absolute(config["fsquota"])
        old, raw = site.read(SNAPSHOT)
        status = validate(old, cluster) if old else "missing"
        current = old or {}
        if action == "refresh" or (action == "discover" and status != "fresh"):
            control, info = directory / "scontrol", directory / "sinfo"
            site.check_path(control, executable=True)
            site.check_path(info, executable=True)
            output = query([control, "show", "config"])
            names = re.findall(r"(?m)^[ \t]*ClusterName[ \t]*=[ \t]*(.*)$", output)
            require([s.strip() for s in names] == [cluster], "ClusterName mismatch")
            groups = partitions(sinfo_rows(query([info, "-h", "-N", "-o", FORMAT])))
            if not members(current.get("partitions", [])) <= members(groups):
                confirm_shrink(control, groups)
            current = dict(schema_version=1, cluster_id=cluster,
                           updated_at=datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
                           source_host=identifier(socket.gethostname()),
                           revision=positive(current.get("revision", 0) + 1), partitions=groups)
            require(site.read(CONFIG)[1] == original, "site configuration changed during discovery")
            site.publish(old, raw, current)
            status = "updated"
        print(json.dumps(dict(action=action, status=status, cluster_id=cluster,
                              revision=current.get("revision"), updated_at=current.get("updated_at"),
                              partitions=len(current.get("partitions", [])))))


if __name__ == "__main__":
    try:
        require(len(sys.argv) == 2 and sys.argv[1] in {"discover", "refresh", "status"},
                "usage: cluster-admin.py discover|refresh|status")
        main(sys.argv[1])
    except (OSError, ValueError, KeyError, TypeError, RecursionError, subprocess.SubprocessError) as error:
        sys.exit(f"cluster-admin: {error}")
