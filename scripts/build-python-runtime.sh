#!/usr/bin/env bash
# Build the unified, relocatable Python 3.11 runtime at <output>/runtime/python.
# Zero dependency on host Python (compatible with Rocky Linux 8.9 glibc 2.28).
set -Eeuo pipefail
unset LD_LIBRARY_PATH LD_PRELOAD NODE_OPTIONS NODE_PATH PYTHONHOME PYTHONPATH
umask 022

output=
cache=
offline=false
python_release=20261208
python_sha256=c1f4fc504368f6dc26d486edf0a0ba49e5dbf0edaab4de11e66ff713df8c4203
script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
repo_root=$(cd -- "$script_dir/.." && pwd -P)
source "$script_dir/version-lock.sh"
python_version=$(locked_value "$repo_root/config/versions.lock.yaml" python)
[[ $python_version =~ ^3\.11\.[0-9]+$ ]] || { echo 'Expected a locked Python 3.11.x runtime' >&2; exit 1; }
bridge_host_src=/opt/virtuoso-bridge-lite/src

packages=(
  numpy
  matplotlib
  Pillow
  python-dotenv
  pydantic
  PyYAML
  markdownify
)

die() { printf 'build-python-runtime: %s\n' "$*" >&2; exit 1; }
log() { printf 'build-python-runtime: %s\n' "$*" >&2; }

while (($#)); do
  case "$1" in
    --output|--cache)
      [[ -n ${2:-} && $2 != --* ]] || die "$1 requires a value"
      case "$1" in
        --output) output=$2 ;;
        --cache) cache=$2 ;;
      esac
      shift 2
      ;;
    --offline) offline=true; shift ;;
    -h|--help)
      printf '%s\n' 'Usage: build-python-runtime.sh --output BASE_DIR --cache CACHE_DIR [--offline]'
      exit 0
      ;;
    *) die "unknown argument: $1" ;;
  esac
done

[[ -n $output && -n $cache ]] || die '--output and --cache are required'
[[ $(uname -m) == x86_64 ]] || die 'bundled Python archive requires x86_64'

mkdir -p -- "$cache"
archive_name="cpython-${python_version}+${python_release}-x86_64-unknown-linux-gnu-install_only_stripped.tar.gz"
archive="$cache/$archive_name"
archive_url="https://github.com/astral-sh/python-build-standalone/releases/download/${python_release}/${archive_name}"
wheels_dir="$cache/python-wheels-${python_version}"
wheels_lock="$wheels_dir/SHA256SUMS"

curl_flags=(--fail --silent --show-error --location --connect-timeout 20 --max-time 600 --retry 2)
if [[ ! -f $archive ]]; then
  [[ $offline == false ]] || die "Python standalone archive missing from cache: $archive"
  log "downloading standalone CPython ${python_version}+${python_release}"
  dl_tmp=$(mktemp -- "$cache/.python-download.XXXXXX")
  trap 'rm -f -- "${dl_tmp:-}"' EXIT
  curl "${curl_flags[@]}" "$archive_url" -o "$dl_tmp"
  actual_sha=$(sha256sum < "$dl_tmp" | awk '{print $1}')
  [[ $actual_sha == "$python_sha256" ]] || die "SHA-256 mismatch for $archive_name: got $actual_sha"
  mv -fT -- "$dl_tmp" "$archive"
  trap - EXIT
else
  actual_sha=$(sha256sum < "$archive" | awk '{print $1}')
  [[ $actual_sha == "$python_sha256" ]] || die "cached $archive_name failed SHA-256 verification"
fi

py_dir="$output/runtime/python"
rm -rf -- "$py_dir"
mkdir -p -- "$py_dir"
tar -xzf "$archive" --strip-components=1 --no-same-owner -C "$py_dir"

py_bin="$py_dir/bin/python3"
[[ -x $py_bin ]] || die "extracted Python runtime missing bin/python3"
ln -sf python3 "$py_dir/bin/python"

# Ensure offline wheel cache is populated and verified.
if [[ ! -f $wheels_lock ]]; then
  [[ $offline == false ]] || die "Python offline wheel cache missing: $wheels_dir"
  log "downloading manylinux x86_64 wheels for ${packages[*]}"
  stage_wheels=$(mktemp -d -- "$cache/.python-wheels.XXXXXX")
  trap 'rm -rf -- "${stage_wheels:-}"' EXIT
  "$py_bin" -m pip download \
    --dest "$stage_wheels" \
    --only-binary=:all: \
    --platform manylinux_2_28_x86_64 \
    --platform manylinux2014_x86_64 \
    --platform manylinux_2_17_x86_64 \
    --platform linux_x86_64 \
    --python-version 3.11 \
    --implementation cp \
    --abi cp311 \
    "${packages[@]}"
  (cd -- "$stage_wheels" && find . -maxdepth 1 -type f -name '*.whl' -printf '%f\n' | LC_ALL=C sort | xargs -r sha256sum -- > SHA256SUMS)
  rm -rf -- "$wheels_dir"
  mv -T -- "$stage_wheels" "$wheels_dir"
  trap - EXIT
else
  (cd -- "$wheels_dir" && sha256sum --check --strict SHA256SUMS >/dev/null)
fi

log "installing offline Python wheels into $py_dir"
"$py_bin" -m pip install \
  --no-index \
  --find-links "$wheels_dir" \
  --no-cache-dir \
  --disable-pip-version-check \
  "${packages[@]}"

site_packages=$("$py_bin" -c 'import sysconfig; print(sysconfig.get_path("purelib"))')
[[ -d $site_packages ]] || die "could not locate site-packages inside $py_dir"

# Build and install self-contained patched virtuoso_bridge wheel (shared CDF engine, zero runtime /opt dependency).
vb_wheel_stage=$(mktemp -d /tmp/ns-vb-whl.XXXXXX)
trap 'rm -rf -- "${vb_wheel_stage:-}"' EXIT
log "building offline patched virtuoso_bridge wheel (with shared Novosense CDF engine)"
"$py_bin" "$repo_root/patches/virtuoso-bridge/build-offline-virtuoso-bridge.py" \
  --cache-src "$cache/virtuoso-bridge-src" \
  --host-src "$bridge_host_src" \
  --output-dir "$vb_wheel_stage"
"$py_bin" -m pip install \
  --no-index \
  --no-deps \
  --no-cache-dir \
  --disable-pip-version-check \
  "$vb_wheel_stage"/virtuoso_bridge-*.whl
rm -rf -- "$vb_wheel_stage"
trap - EXIT

# Sandbox-safe matplotlib config dir when ~/.config/matplotlib is read-only.
cat > "$site_packages/sitecustomize.py" <<'PY'
import os

if "MPLCONFIGDIR" not in os.environ:
    cfg = os.path.expanduser("~/.config/matplotlib")
    if not (os.path.isdir(cfg) and os.access(cfg, os.W_OK)):
        os.environ["MPLCONFIGDIR"] = f"/tmp/mplconfig-{os.getuid()}"
PY

# Make installed console scripts relocatable (avoid baking temporary stage paths in shebangs).
"$py_bin" - "$py_dir/bin" <<'PY'
import os, pathlib, stat, sys

bin_dir = pathlib.Path(sys.argv[1])
for entry in bin_dir.iterdir():
    if entry.is_symlink() or not entry.is_file():
        continue
    raw = entry.read_bytes()
    if not raw.startswith(b"#!"):
        continue
    first_nl = raw.find(b"\n")
    if first_nl < 0:
        continue
    first_line = raw[:first_nl]
    if b"python" not in first_line:
        continue
    rest = raw[first_nl + 1:]
    reloc = b"#!/bin/sh\n'''exec' \"$(dirname -- \"$0\")/python3\" \"$0\" \"$@\"\n' '''\n"
    entry.write_bytes(reloc + rest)
    entry.chmod(entry.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
PY

# Expose relocatable virtuoso-bridge CLI shim (only active when /opt/virtuoso-bridge-lite exists).
cat > "$py_dir/bin/virtuoso-bridge" <<'SH'
#!/bin/sh
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
exec "$here/python3" -c 'import sys; from virtuoso_bridge.cli import main; sys.argv[0] = "virtuoso-bridge"; sys.exit(main())' "$@"
SH
chmod 755 -- "$py_dir/bin/virtuoso-bridge"

# Expose read-only NFS-safe Cadence FTS5 offline search CLI (queries $NOVOSENSE_CADENCE_INDEX_DIR/search.sqlite).
cat > "$py_dir/bin/ns-cadence-search" <<'SH'
#!/bin/sh
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
exec "$here/python3" - "$@" <<'PYEOF'
import argparse, json, os, re, sqlite3, sys
from pathlib import Path

def resolve_index_dir(explicit=None):
    if explicit:
        return Path(explicit).expanduser()
    for env_key in ("NOVOSENSE_CADENCE_INDEX_DIR", "VB_INDEX_DIR"):
        val = os.environ.get(env_key, "").strip()
        if val and (Path(val).expanduser() / "search.sqlite").is_file():
            return Path(val).expanduser()
    base = os.environ.get("NOVOSENSE_BASE_DIR", "").strip()
    if base and (Path(base) / "cadence-index" / "search.sqlite").is_file():
        return Path(base) / "cadence-index"
    inferred = Path(sys.executable).resolve().parents[3] / "cadence-index"
    return inferred

def fts_query(raw):
    try:
        from virtuoso_bridge.unified_search import _fts_query
        return _fts_query(raw)
    except Exception:
        toks = [t for t in re.findall(r"[A-Za-z0-9_./:-]+", raw) if t]
        return " ".join('"' + t.replace('"', '""') + '"' for t in toks)

def open_ro(db_file):
    uri = f"file:{db_file.resolve()}?mode=ro&immutable=1"
    return sqlite3.connect(uri, uri=True)

def main():
    ap = argparse.ArgumentParser(prog="ns-cadence-search", description="Read-only offline search over prebuilt Cadence SKILL/doc index.")
    ap.add_argument("--index-dir", default=None)
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("status", help="Show index status and counts")
    sp = sub.add_parser("search", help="Search SKILL APIs and Cadence docs")
    sp.add_argument("query")
    sp.add_argument("--kinds", nargs="+", default=None, help="Filter kinds: skill doc topic lib cell file")
    sp.add_argument("--limit", type=int, default=15)
    sp.add_argument("--full", action="store_true", help="Print full indexed body text instead of short snippet")
    sp.add_argument("--json", action="store_true", dest="as_json")
    args = ap.parse_args()

    idx_dir = resolve_index_dir(args.index_dir)
    db_file = idx_dir / "search.sqlite"
    man_file = idx_dir / "manifest.json"
    if args.cmd == "status":
        man = json.loads(man_file.read_text(encoding="utf-8")) if man_file.is_file() else {}
        out = {
            "available": db_file.is_file(),
            "index_dir": str(idx_dir),
            "db": str(db_file),
            "size_bytes": db_file.stat().st_size if db_file.is_file() else 0,
            "built_at": man.get("built_at"),
            "counts": man.get("kinds", {}),
        }
        print(json.dumps(out, ensure_ascii=False, indent=2))
        return 0 if db_file.is_file() else 1

    if not db_file.is_file():
        print(f"Cadence offline index not found at {db_file}", file=sys.stderr)
        return 1
    match = fts_query(args.query)
    if not match:
        print("[]" if args.as_json else "(empty query)")
        return 0
    where = ["entries MATCH ?"]
    params = [match]
    if args.kinds:
        where.append("kind IN (" + ",".join("?" * len(args.kinds)) + ")")
        params.extend(args.kinds)
    raw_q = args.query.strip()
    sql = (
        "SELECT kind, path, title, body, snippet(entries, 6, '[', ']', '…', 24) AS snip, "
        "bm25(entries, 0,0,0,0,0, 6.0, 1.0) AS rank "
        "FROM entries WHERE " + " AND ".join(where) +
        " ORDER BY CASE WHEN lower(title) = lower(?) THEN 0 ELSE 1 END, rank LIMIT ?"
    )
    params.append(raw_q)
    params.append(max(1, min(args.limit, 100)))
    con = open_ro(db_file)
    try:
        rows = list(con.execute(sql, params))
    finally:
        con.close()
    hits = []
    for k, p, t, b, s, r in rows:
        use_full = args.full or k == "skill"
        cap = 4000 if args.full else 2000
        text_out = (b or "").strip()[:cap] if use_full else (s or "")
        hits.append({"kind": k, "title": t, "path": p, "snippet": text_out, "score": round(-float(r), 2)})
    if args.as_json:
        print(json.dumps(hits, ensure_ascii=False, indent=2))
    else:
        for h in hits:
            print(f"[{h['kind']}] {h['title']}")
            if h["path"]:
                print(f"  path: {h['path']}")
            if h["snippet"]:
                print(f"  {h['snippet']}")
    return 0

raise SystemExit(main())
PYEOF
SH
chmod 755 -- "$py_dir/bin/ns-cadence-search"

# Copy minimal smoke verification with isolated environment (no host Python, no network).
smoke_tmp=$(mktemp -d /tmp/ns-py-smoke.XXXXXX)
trap 'rm -rf -- "${smoke_tmp:-}"' EXIT
env -i PATH="$py_dir/bin:/usr/bin:/bin" HOME="$smoke_tmp" \
  "$py_bin" - "$smoke_tmp" "$py_dir" <<'PY'
import os, pathlib, sys
import numpy as np
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
from PIL import Image

smoke = pathlib.Path(sys.argv[1])
py_dir = pathlib.Path(sys.argv[2]).resolve()
exe = pathlib.Path(sys.executable).resolve()
assert str(exe).startswith(str(py_dir)), f"Unexpected python executable: {exe}"

x = np.linspace(0, 1, 16)
fig, ax = plt.subplots()
ax.plot(x, x ** 2)
png = smoke / "smoke.png"
fig.savefig(png)
plt.close(fig)
with Image.open(png) as im:
    assert im.size[0] > 0 and im.size[1] > 0

import subprocess, virtuoso_bridge
from virtuoso_bridge.spectre.psf import read_psf_ascii, result_file
vb_file = pathlib.Path(virtuoso_bridge.__file__).resolve()
assert str(vb_file).startswith(str(py_dir)), f"virtuoso_bridge must be self-contained inside {py_dir}, got {vb_file}"
assert "/opt/virtuoso-bridge-lite" not in str(vb_file), f"virtuoso_bridge fell back to /opt: {vb_file}"
cli_out = subprocess.check_output([str(py_dir / "bin" / "virtuoso-bridge"), "--help"], text=True)
assert "usage: virtuoso-bridge" in cli_out, f"virtuoso-bridge CLI shim failed: {cli_out[:120]}"
print(f"python smoke ok: {sys.version.split()[0]} at {exe} (bridge={vb_file})")
PY
env -i PATH="$py_dir/bin:/usr/bin:/bin" HOME="$smoke_tmp" \
  "$py_bin" "$repo_root/patches/virtuoso-bridge/verify-offline-virtuoso-bridge.py" "$py_dir" "$repo_root" 
rm -rf -- "$smoke_tmp"
trap - EXIT

actual_ver=$("$py_bin" -c 'import sys; print(".".join(map(str, sys.version_info[:3])))')
[[ $actual_ver == "$python_version" ]] || { echo "Unexpected Python version: $actual_ver" >&2; exit 1; }
{
  printf 'python=%s\nrelease=%s\nsha256=%s\n' "$actual_ver" "$python_release" "$python_sha256"
  printf 'packages=%s\n' "${packages[*]}"
  printf 'bridge_mode=bundled-patched-wheel\n'
} > "$py_dir/PYTHON_MARKER"
log "standalone Python $actual_ver ready at $py_dir"
