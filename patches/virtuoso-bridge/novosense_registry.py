"""Per-user, host-local Virtuoso discovery and loopback port reservations."""

from __future__ import annotations

import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
import errno
import fcntl
import hmac
import json
import math
import os
from pathlib import Path
import pwd
import re
import secrets
import socket
import stat
import sys
import tempfile
import time


HOST = "127.0.0.1"
KINDS = ("gui", "managed_xvfb")
PORT_KEYS = ("RB_PORT_OVERRIDE", "RB_PORT", "NOVOSENSE_BRIDGE_PORT", "VB_LOCAL_PORT", "VB_REMOTE_PORT")


def _private_dir(path: Path) -> Path:
    path.mkdir(mode=0o700, exist_ok=True)
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o700:
        raise PermissionError(f"Expected a private, owned 0700 directory: {path}")
    return path


def _root() -> Path:
    override = os.getenv("NOVOSENSE_VIRTUOSO_REGISTRY_DIR")
    path = Path(override) if override else Path(f"/tmp/novalab-{pwd.getpwuid(os.getuid()).pw_name}")
    if not path.is_absolute() or path.resolve() != path or not path.is_relative_to("/tmp"):
        raise ValueError(f"Expected an absolute local /tmp path without symlinks: {path}")
    return _private_dir(path.parent if override and path.name == "virtuoso-instances" else path)


def registry_dir() -> Path:
    root = _root()
    return _private_dir(Path(os.getenv("NOVOSENSE_VIRTUOSO_REGISTRY_DIR") or root / "virtuoso-instances"))


def _pid_name(pid: int) -> str:
    if type(pid) is not int or pid <= 0:
        raise ValueError("pid must be a positive integer")
    return str(pid)


def bridge_pid_dir(pid: int) -> Path:
    return _private_dir(_private_dir(_root() / "bridge") / _pid_name(pid))


@contextmanager
def _locked():
    flags = os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK
    with os.fdopen(os.open(_root() / "port-alloc.lock", flags, 0o600), "rb+") as lock:
        info = os.fstat(lock.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_nlink != 1:
            raise PermissionError("Unsafe port allocation lock")
        deadline = time.monotonic() + 3
        while True:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    raise TimeoutError("Timed out acquiring Virtuoso registry lock")
                time.sleep(0.01)
        yield


def current_boot_id() -> str:
    return Path("/proc/sys/kernel/random/boot_id").read_text().strip()


def read_proc_start_ticks(pid: int) -> int | None:
    try:
        data = (Path("/proc") / _pid_name(pid) / "stat").read_bytes()
    except (FileNotFoundError, ProcessLookupError):
        return None
    fields = data.rsplit(b") ", 1)[-1].split()
    return None if fields[0] in (b"Z", b"X") else int(fields[19])


def _number(value, name: str) -> int:
    if not re.fullmatch(r"[0-9]{1,5}", str(value)):
        raise ValueError(f"Invalid decimal {name}: {value!r}")
    return int(value)


def _port(value) -> int:
    """Validate an allocation port strictly within CONTRACT-01 (1024-32767)."""
    port = _number(value, "port")
    if not 1024 <= port <= 32767:
        raise ValueError("Bridge port must be within 1024-32767")
    return port


def _discovery_port(value) -> int:
    """Validate an existing local GUI discovery port (1024-65535)."""
    port = _number(value, "port")
    if not 1024 <= port <= 65535:
        raise ValueError("Discovered GUI bridge port must be within 1024-65535")
    return port


def _pool(env, prefix: str, base: int, span: int) -> range:
    base = _number(env.get(prefix + "_BASE") or base, "port base")
    span = _number(env.get(prefix + "_SPAN") or span, "port span")
    if not span or base < 26000 or base + span > 32000:
        raise ValueError(f"{prefix} pool must be within 26000-31999")
    return range(base, base + span)


def resolve_primary_port(username=None, uid=None, environ=None) -> int:
    env = os.environ if environ is None else environ
    host = env.get("VB_DAEMON_HOST") or env.get("VB_REMOTE_HOST") or "localhost"
    for key in PORT_KEYS if host in (HOST, "localhost", "::1") else PORT_KEYS[:3]:
        if env.get(key):
            return _port(env[key])
    pool = _pool(env, "NOVOSENSE_BRIDGE_PORT", 26000, 6000)
    uid = os.getuid() if uid is None else uid
    username = username if username is not None else pwd.getpwuid(uid).pw_name
    offset = int(username[2:]) if re.fullmatch(r"ns[0-9]+", username) else uid
    return pool[offset % len(pool)]


def _live_records(prune_stale: bool) -> list[dict]:
    records = []
    boot = current_boot_id()
    for path in sorted(registry_dir().glob("*.json")):
        if not path.stem.isdecimal():
            continue
        try:
            with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as source:
                info = os.fstat(source.fileno())
                if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
                        or stat.S_IMODE(info.st_mode) != 0o600 or info.st_size > 65536):
                    continue
                record = json.load(source)
        except (OSError, ValueError, RecursionError):
            continue
        if not isinstance(record, dict) or record.get("schema_version") != 1:
            continue
        pid, ticks = record.get("pid"), record.get("start_ticks")
        if type(pid) is not int or pid <= 0 or path.stem != str(pid) or type(ticks) is not int:
            continue
        if record.get("boot_id") != boot or read_proc_start_ticks(pid) != ticks:
            if prune_stale:
                try:
                    if os.path.samestat(info, path.lstat()):
                        path.unlink(missing_ok=True)
                except FileNotFoundError:
                    continue
            continue
        port, kind = record.get("port"), record.get("kind")
        max_port = 65535 if kind == "gui" else 32767
        if (record.get("host") == HOST and type(port) is int and 1024 <= port <= max_port
                and kind in KINDS and record.get("instance_id") == f"{kind}-{pid}-{ticks}"
                and isinstance(record.get("cwd"), str) and isinstance(record.get("cds_lib_path"), str)):
            records.append(record)
    return records


def _allocate(kind: str, preferred_port, reserved: set[int]) -> int:
    if kind not in KINDS:
        raise ValueError(f"Invalid instance kind: {kind}")

    def available(port):
        if port in reserved:
            return False
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
            try:
                probe.bind((HOST, port))
            except OSError as error:
                if error.errno != errno.EADDRINUSE:
                    raise
                return False
            return True

    if preferred_port is not None:
        preferred_port = _port(preferred_port)
    if kind == "gui":
        primary = resolve_primary_port() if os.getenv("RB_PORT_OVERRIDE") or preferred_port is None else preferred_port
        if available(primary):
            return primary
    pool = _pool(os.environ, "NOVOSENSE_BRIDGE_DYNAMIC_PORT", 29000, 3000)
    start = secrets.randbelow(len(pool))
    for offset in range(len(pool)):
        port = pool[(start + offset) % len(pool)]
        if available(port):
            return port
    raise RuntimeError("No free loopback port in the dynamic bridge pool")


def pick_free_port(kind="gui", preferred_port=None) -> int:
    """Probe only. Use register_instance for atomic allocation and reservation."""
    with _locked():
        return _allocate(kind, preferred_port, {item["port"] for item in _live_records(True)})


def register_instance(pid: int, cwd, port=None, *, kind="gui", cds_lib_path=None,
                      display=None, cds_log_path=None, preferred_port=None,
                      identity_path=None) -> dict:
    """Publish a known daemon port, or reserve a free port before daemon launch."""
    directory = Path(cwd).resolve(strict=True)
    if not directory.is_dir() or kind not in KINDS:
        raise ValueError("Invalid cwd or instance kind")
    ticks = read_proc_start_ticks(pid)
    if ticks is None:
        raise ValueError(f"Process {pid} is not running")
    if os.stat(f"/proc/{pid}").st_uid != os.getuid():
        raise PermissionError(f"Process {pid} is not owned by the current user")
    library = ""
    if cds_lib_path:
        library = str((directory / cds_lib_path).resolve())
    elif (directory / "cds.lib").is_file():
        library = str((directory / "cds.lib").resolve())
    log = Path(cds_log_path or "~/CDS.log").expanduser()
    with _locked():
        live = _live_records(True)
        previous = next((item for item in live if item["pid"] == pid), None)
        reserved = {item["port"] for item in live if item["pid"] != pid}
        if port is None:
            chosen = _allocate(kind, preferred_port, reserved)
        else:
            chosen = _discovery_port(port) if kind == "gui" else _port(port)
            if chosen in reserved or preferred_port is not None:
                raise ValueError("Conflicting bridge port reservation")
            if kind == "managed_xvfb" and chosen not in _pool(os.environ, "NOVOSENSE_BRIDGE_DYNAMIC_PORT", 29000, 3000):
                raise ValueError("Managed bridge port outside dynamic pool")
        runtime = bridge_pid_dir(pid)
        resolved_identity = str(runtime / "identity.txt")
        if identity_path:
            if "\0" in str(identity_path) or "\n" in str(identity_path) or "\r" in str(identity_path):
                raise ValueError("Invalid identity_path")
            resolved_identity = str(Path(identity_path).expanduser().resolve())
        now = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        record = {
            "schema_version": 1, "instance_id": f"{kind}-{pid}-{ticks}", "kind": kind,
            "pid": pid, "start_ticks": ticks, "boot_id": current_boot_id(), "host": HOST,
            "port": chosen, "cwd": str(directory), "cds_lib_path": library,
            "display": os.getenv("DISPLAY", "") if display is None else display,
            "cds_log_path": str(directory / log), "identity_path": resolved_identity,
            "log_path": str(runtime / "bridge.log"),
            "started_at": previous.get("started_at", now) if previous else now, "updated_at": now,
        }
        target = registry_dir() / f"{pid}.json"
        with tempfile.NamedTemporaryFile(mode="w", dir=target.parent, delete=False) as temporary:
            try:
                json.dump(record, temporary)
                temporary.flush()
                os.replace(temporary.name, target)
            finally:
                Path(temporary.name).unlink(missing_ok=True)
        return record


def unregister_instance(pid: int) -> None:
    with _locked():
        (registry_dir() / f"{_pid_name(pid)}.json").unlink(missing_ok=True)


def _handshake(record: dict, timeout: float) -> bool:
    try:
        from virtuoso_bridge import daemon_auth
    except ImportError:
        daemon_auth = None

    def sign(*parts: bytes) -> bytes:
        frame = b"".join(str(len(part)).encode() + b":" + part for part in parts)
        return hmac.digest(token.encode(), frame, "sha256").hex().encode()

    try:
        if daemon_auth:
            token = daemon_auth.read_local_token()
        else:
            path = os.getenv("VB_BRIDGE_TOKEN") or "~/.virtuoso-bridge/bridge_token"
            token = Path(path).expanduser().read_text().strip().lower()
        if not token or not re.fullmatch("[a-f0-9]{64}", token):
            return False
        nonce = secrets.token_hex(16)
        mac = (daemon_auth.hello_mac(token, nonce=nonce) if daemon_auth else
               sign(b"vb1-hello", b"1", nonce.encode()).decode())
        payload = {"op": "hello", "proto": 1, "nonce": nonce, "mac": mac}
        deadline = time.monotonic() + timeout
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as client:
            client.settimeout(timeout)
            client.connect((HOST, record["port"]))
            client.settimeout(max(0, deadline - time.monotonic()))
            client.sendall(json.dumps(payload).encode())
            client.shutdown(socket.SHUT_WR)
            data = bytearray()
            while len(data) <= 65536:
                client.settimeout(max(0, deadline - time.monotonic()))
                chunk = client.recv(4096)
                if not chunk:
                    break
                data.extend(chunk)
            else:
                return False
        if data[:1] != b"\x02":
            return False
        if daemon_auth:
            try:
                body = daemon_auth.verify_response_bytes(bytes(data), token, nonce)[1:]
            except daemon_auth.DaemonAuthError:
                return False
        else:
            body = bytes(data[65:])
            if not hmac.compare_digest(data[1:65], sign(b"vb1-response", nonce.encode(), b"\x02", body)):
                return False
        caps = json.loads(body)
        return (isinstance(caps, dict) and caps.get("auth") == "on" and caps.get("proto") == 1
                and caps.get("virtuoso_pid") == record["pid"])
    except (OSError, ValueError, RecursionError):
        return False


def verify_instance(record: dict, timeout: float = 1.5) -> bool:
    """Authenticate a single selected local Virtuoso instance via hello handshake."""
    if not math.isfinite(timeout) or timeout <= 0:
        raise ValueError("Handshake timeout must be positive and finite")
    return _handshake(record, timeout)


def list_live_instances(verify_handshake=True, prune_stale=True, timeout=1.5) -> list[dict]:
    if not math.isfinite(timeout) or timeout <= 0:
        raise ValueError("Handshake timeout must be positive and finite")
    with _locked():
        records = _live_records(prune_stale)
    return [item for item in records if not verify_handshake or _handshake(item, timeout)]


def select_instance(instances, instance_id=None, cds_lib_path=None, cwd=None) -> dict:
    def result(matches, match_reason=None):
        if len(matches) == 1:
            out = {"status": "matched", "instance": matches[0], "candidates": matches}
        else:
            out = {"status": "ambiguous" if matches else "none", "instance": None, "candidates": matches}
        if match_reason is not None:
            out["match_reason"] = match_reason
        return out

    records = sorted(instances, key=lambda item: item["instance_id"])
    if instance_id is not None:
        return result([item for item in records if item["instance_id"] == instance_id], "instance_id")
    if cds_lib_path:
        library = Path(cds_lib_path).resolve()
        matches = [item for item in records if item.get("cds_lib_path") and Path(item["cds_lib_path"]).resolve() == library]
        if matches:
            return result(matches, "cds_lib_path")
        return result([], "not_found")
    if cwd:
        directory = Path(cwd).resolve()
        matches = []
        for item in records:
            if item.get("cwd") and Path(item["cwd"]).resolve() == directory:
                matches.append(item)
            elif item.get("cds_lib_path"):
                parent = Path(item["cds_lib_path"]).resolve().parent
                if directory.is_relative_to(parent) or parent.is_relative_to(directory):
                    matches.append(item)
        if matches:
            return result(matches, "workspace")
    if cds_lib_path is not None or cwd is not None:
        return result([], "not_found")
    return result(records, "single" if len(records) == 1 else ("unmatched" if records else "none"))


def select_live_instance(instance_id=None, cds_lib_path=None, cwd=None, *,
                         prune_stale=True, timeout=1.5) -> dict:
    """Filter registry metadata first; only handshake the matched candidate(s)."""
    if not math.isfinite(timeout) or timeout <= 0:
        raise ValueError("Handshake timeout must be positive and finite")
    records = list_live_instances(verify_handshake=False, prune_stale=prune_stale, timeout=timeout)
    selection = select_instance(records, instance_id=instance_id, cds_lib_path=cds_lib_path, cwd=cwd)
    if selection["status"] == "none":
        return selection
    verified = [item for item in selection["candidates"] if _handshake(item, timeout)]
    if len(verified) == 1:
        return {"status": "matched", "instance": verified[0], "candidates": verified,
                "match_reason": selection.get("match_reason", "matched")}
    return {"status": "ambiguous" if verified else "none", "instance": None, "candidates": verified,
            "match_reason": selection.get("match_reason", "none") if verified else "handshake_failed"}


def _skill_output(record):
    resources = Path(__file__).resolve().parent / "virtuoso/basic/resources"
    values = {
        "RB_PORT_OVERRIDE": record["port"], "RB_PORT": record["port"],
        "RB_IDENTITY_PATH": record["identity_path"], "RB_LOG_PATH": record["log_path"],
        "RB_DAEMON_PATH": resources / "ramic_bridge_daemon_3.py",
        "RB_PYTHON_PATH": sys.executable, "RB_SKILL_PATH": resources / "ramic_bridge.il",
    }
    for key, value in values.items():
        if "\n" in str(value) or "\r" in str(value):
            raise ValueError("Invalid newline in SKILL environment")
        print(f"{key}={value}")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    prepare = commands.add_parser("prepare")
    prepare.add_argument("--pid", required=True, type=int)
    prepare.add_argument("--cwd", required=True)
    prepare.add_argument("--port")
    prepare.add_argument("--cds-lib", dest="cds_lib_path")
    prepare.add_argument("--kind", choices=KINDS, default="gui")
    prepare.add_argument("--display")
    prepare.add_argument("--cds-log", dest="cds_log_path")
    prepare.add_argument("--preferred-port")
    prepare.add_argument("--identity-path", dest="identity_path")
    output = prepare.add_mutually_exclusive_group()
    output.add_argument("--skill", action="store_true")
    output.add_argument("--json", action="store_true")
    commands.add_parser("unregister").add_argument("--pid", required=True, type=int)
    listing = commands.add_parser("list")
    listing.add_argument("--no-handshake", action="store_true")
    listing.add_argument("--no-prune", action="store_true")
    listing.add_argument("--json", action="store_true")
    select = commands.add_parser("select")
    select.add_argument("--instance-id")
    select.add_argument("--cds-lib", dest="cds_lib_path")
    select.add_argument("--cwd")
    select.add_argument("--json", action="store_true")
    args = vars(parser.parse_args())
    command = args.pop("command")
    args.pop("json", None)
    try:
        if command == "prepare":
            skill = args.pop("skill")
            result = register_instance(**args)
            if skill:
                return _skill_output(result)
        elif command == "unregister":
            return unregister_instance(**args)
        elif command == "list":
            result = list_live_instances(not args["no_handshake"], not args["no_prune"])
        else:
            result = select_live_instance(**args)
        print(json.dumps(result))
    except (ValueError, OSError, RuntimeError) as error:
        parser.error(str(error))


if __name__ == "__main__":
    main()
