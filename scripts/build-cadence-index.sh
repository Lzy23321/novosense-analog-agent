#!/usr/bin/env bash
set -euo pipefail

# Build and cache shared read-only SQLite FTS5 indexes for installed Cadence
# SKILL (.fnd) and documentation trees (zero writes at query time; NFS-safe).

unset LD_LIBRARY_PATH LD_PRELOAD VB_DOC_ROOTS VB_SKILL_ROOTS
export PYTHONDONTWRITEBYTECODE=1

log() { printf 'build-cadence-index: %s\n' "$*"; }
die() { printf 'build-cadence-index: error: %s\n' "$*" >&2; exit 1; }
usage() {
  cat <<'HELP'
Usage: build-cadence-index.sh --output DIR --cache DIR --python BIN [options]
  --cds-dir DIR       One IC installation (default: CDS_INST_DIR or first known installation)
  --by-version        Build cadence-index/<IC tag>/search.sqlite instead of cadence-index/search.sqlite
  --all-installed     Refresh changed IC versions under /apps/Cadence and /eda/cadence (implies --by-version)
  --cds-dirs DIR,...  With --all-installed, scan only these comma-separated IC installations
  --spectre           Scan /apps/Cadence and /eda/cadence for Spectre only
                      All Spectre modes write spectre-index/<SPECTRE tag>/search.sqlite
  --spectre-dir DIR   Build only this Spectre installation (no Finder required)
  --spectre-dirs LIST Build only these comma-separated Spectre installations
  --rebuild           Ignore both published and cached indexes
  -h, --help          Show this help
HELP
}

output=
cache=
python_bin=
cds_dir=
cds_dirs=
spectre=false
spectre_dir=
spectre_dirs=
rebuild=false
by_version=false
all_installed=false

while (($#)); do
  case $1 in
    --output|--cache|--python|--cds-dir|--cds-dirs|--spectre-dir|--spectre-dirs)
      [[ -n ${2:-} && $2 != --* ]] || die "$1 requires a value"
      case $1 in
        --output) output=$2 ;;
        --cache) cache=$2 ;;
        --python) python_bin=$2 ;;
        --cds-dir) cds_dir=$2 ;;
        --cds-dirs) cds_dirs=$2 ;;
        --spectre-dir) spectre=true; spectre_dir=$2 ;;
        --spectre-dirs) spectre=true; spectre_dirs=$2 ;;
      esac
      shift 2 ;;
    --spectre) spectre=true; shift ;;
    --by-version) by_version=true; shift ;;
    --all-installed) all_installed=true; by_version=true; shift ;;
    --rebuild) rebuild=true; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown option: $1" ;;
  esac
done

[[ $spectre == false || ( -z $cds_dir && -z $cds_dirs ) ]] || die "Spectre options conflict with IC directories"
[[ -z $spectre_dir || ( -z $spectre_dirs && $all_installed == false ) ]] || die "--spectre-dir conflicts with --spectre-dirs or --all-installed"
[[ $spectre_dirs != ,* && $spectre_dirs != *, && $spectre_dirs != *,,* ]] || die "empty entry in --spectre-dirs"
[[ -z $cds_dir || $all_installed == false ]] || die "--cds-dir conflicts with --all-installed"
[[ -z $cds_dirs || $all_installed == true ]] || die "--cds-dirs requires --all-installed"
[[ $cds_dirs != ,* && $cds_dirs != *, && $cds_dirs != *,,* ]] || die "empty entry in --cds-dirs"
[[ -n $output && -n $cache && -n $python_bin ]] || die "--output, --cache, and --python are required"
[[ -f $python_bin && -x $python_bin ]] || die "python binary not executable: $python_bin"

if [[ $spectre == true ]]; then
  by_version=true
  all_installed=true
  if [[ -n $spectre_dir ]]; then
    candidates=("$spectre_dir")
  elif [[ -n $spectre_dirs ]]; then
    IFS=, read -r -a candidates <<< "$spectre_dirs"
  else
    candidates=(/apps/Cadence/SPECTRE[0-9]* /eda/cadence/SPECTRE[0-9]*)
  fi
elif [[ $all_installed == true ]]; then
  if [[ -n $cds_dirs ]]; then
    IFS=, read -r -a candidates <<< "$cds_dirs"
  else
    candidates=(/apps/Cadence/IC[0-9]* /eda/cadence/IC[0-9]*)
  fi
elif [[ -n ${cds_dir:-${CDS_INST_DIR:-}} ]]; then
  candidates=("${cds_dir:-$CDS_INST_DIR}")
else
  candidates=(/apps/Cadence/{IC261,IC251,IC231,IC618.320,IC618} /eda/cadence/{IC261,IC231,IC618})
fi

"$python_bin" -I -B - "$python_bin" "$output" "$cache" "$by_version" "$all_installed" "$rebuild" "$spectre" "${candidates[@]}" <<'PY'
import hashlib, json, os, re, shutil, sqlite3, subprocess, sys, tempfile, uuid
from contextlib import closing
from pathlib import Path

python, output, cache, by_version, all_installed, rebuild, spectre, *candidates = sys.argv[1:]
spectre = spectre == "true"
family = "SPECTRE" if spectre else "IC"
index_dir = "spectre-index" if spectre else "cadence-index"
output, cache = Path(output), Path(cache)
module = "virtuoso_bridge.unified_search"
db, mirror = "search.sqlite", "manifest.json"

def log(message):
    print(f"build-cadence-index: {message}", flush=True)

def checked_dir(path):
    if path.is_symlink():
        raise ValueError(f"refusing symlinked path: {path}")
    path.mkdir(parents=True, exist_ok=True)
    return path

def version_info(root, tag):
    # Package patch counters (e.g. icfb p044) can differ from getVersion(t)
    # (e.g. IC26.1-64b.42). Neither is an ISR number. Only trust explicit
    # ISR labels in release headers, never changelog entries or path suffixes.
    markers = {}
    for name in ("ic_index.sdx", "IC_README", "data/subversion", "share/version/icfb64b.lnx86",
                 "share/version/icfb.lnx86", "share/version/dfIIbase.lnx86", "share/version/virtuosoReg.lnx86"):
        path = root / name
        if path.is_file():
            markers[name] = hashlib.sha256(path.read_bytes()).hexdigest()
    release = tag.split(".")[0].split("-")[0].split("_")[0]
    real_tag = re.match(r"^((?:IC|SPECTRE)[0-9]+)(?:[._-]|$)", root.name)
    if real_tag and real_tag[1] != release:
        raise ValueError(f"{tag} conflicts with installation root {root}")
    headers = []
    if "IC_README" in markers:
        headers.append((root / "IC_README").read_bytes().lstrip().split(b"\n", 1)[0])
    if "ic_index.sdx" in markers:
        package = (root / "ic_index.sdx").read_bytes()
        headers.extend(re.findall(rb'\bDisplayName="([^"]+)"', package))
        ids = re.findall(rb'\bReleaseID="((?:IC|SPECTRE)[0-9]+)"', package)
        if ids and set(ids) != {release.encode()}:
            raise ValueError(f"{tag} conflicts with ic_index.sdx")
    binary = root / "tools/dfII/bin/64bit/virtuoso"
    versions = set()
    if binary.is_file():
        info = binary.stat()
        markers["virtuoso"] = [str(binary.resolve()), info.st_size, info.st_mtime_ns]
        with binary.open("rb") as stream:
            tail = b""
            while block := stream.read(4 << 20):
                data = tail + block
                versions.update(re.findall(rb"sub-version[ \t]+(IC[0-9.]+-\d+b\.[0-9A-Za-z._-]+)[ \t\r\n\x00]", data))
                tail = data[-160:]
    if len(versions) > 1:
        raise ValueError(f"conflicting Virtuoso versions in {binary}")
    sub_version = versions.pop().decode() if versions else None
    if sub_version and sub_version.split("-")[0].replace(".", "") != release:
        raise ValueError(f"{tag} conflicts with {sub_version}")
    for label in re.findall(rb"\bIC(6\.\d\.\d|\d{2}\.\d|\d{3})(?!\d)", b"\n".join(headers), re.I):
        if "IC" + label.decode().replace(".", "") != release:
            raise ValueError(f"{tag} conflicts with release header")
    patches = set(re.findall(rb"\bISR[ ._-]?(\d+)\b", b"\n".join(headers), re.I))
    if len(patches) > 1:
        raise ValueError(f"conflicting ISR markers for {tag}")
    return markers, sub_version, "ISR" + patches.pop().decode() if patches else None

def spectre_markers(root, tag):
    release = re.match(r"SPECTRE[0-9]+", tag)[0]
    real_tag = re.match(r"(?:IC|SPECTRE)[0-9]+", root.name)
    if real_tag and real_tag[0] != release:
        raise ValueError(f"{tag} conflicts with installation root {root}")
    markers = {}
    for name in ("ic_index.sdx", "data/subversion"):
        path = root / name
        if not path.is_file():
            continue
        data = path.read_bytes()
        markers[name] = hashlib.sha256(data).hexdigest()
        if name == "ic_index.sdx":
            ids = re.findall(rb'\bReleaseID="((?:IC|SPECTRE)[0-9]+)"', data)
            if ids and set(ids) != {release.encode()}:
                raise ValueError(f"{tag} conflicts with ic_index.sdx")
    return markers

def fingerprint(root, tag):
    if spectre:
        metadata = dict(spectre_tag=tag, version_markers=spectre_markers(root, tag))
    else:
        markers, sub_version, isr = version_info(root, tag)
        metadata = dict(ic_tag=tag, cds_dir=str(root), isr=isr, sub_version=sub_version, version_markers=markers)
    # Mirror unified_search.default_roots and collect_doc: requesting topic
    # refreshes the entire doc group. Also cover nested tool installations.
    digest = hashlib.sha256()
    roots = {"doc": []}
    suffixes = {".html", ".htm", ".txt", ".xml", ".json", ".tgf"}
    if not spectre:
        roots["skill"] = []
        suffixes.add(".fnd")
    def failed(error):
        raise error
    for doc in [root / "doc", *sorted(root.glob("*/doc"))]:
        if not doc.is_dir():
            continue
        roots["doc"].append(str(doc))
        skill = doc / "finder/SKILL"
        if not spectre and skill.is_dir():
            roots["skill"].append(str(skill))
        for directory, dirs, files in os.walk(doc, onerror=failed):
            dirs.sort()
            for name in sorted(files):
                path = Path(directory) / name
                if path.suffix.lower() not in suffixes:
                    continue
                with path.open("rb") as stream:
                    digest.update(os.fsencode(path.relative_to(root)) + b"\0")
                    digest.update(hashlib.file_digest(stream, "sha256").digest())
    return dict(metadata, install_root=str(root),
                doc_fingerprint=digest.hexdigest(), source_roots=roots)

def matches(directory, identity):
    try:
        man = json.loads((directory / mirror).read_text(encoding="utf-8"))
        if not isinstance(man, dict) or not man.get("generation") or any(man.get(k) != v for k, v in identity.items()):
            return False
        uri = (directory / db).resolve().as_uri() + "?mode=ro&immutable=1"
        with closing(sqlite3.connect(uri, uri=True)) as con:
            row = con.execute("SELECT value FROM index_metadata WHERE key='manifest'").fetchone()
            return bool(row and json.loads(row[0]) == man)
    except (OSError, ValueError, sqlite3.Error):
        return False

def build(stage, identity):
    root = identity["install_root"]
    if spectre:
        log(f"building read-only FTS5 index for {root} (doc + topic)...")
        # Keep long reference chapters searchable beyond the CLI's 16k preview.
        from virtuoso_bridge.unified_search import build as build_docs
        os.environ["VB_INDEX_DIR"] = str(stage)
        build_docs(kinds=["doc", "topic"], roots={"doc": list(map(Path, identity["source_roots"]["doc"]))},
                   body_limit=4 << 20)
    else:
        log(f"building read-only FTS5 index for {root} (skill + topic)...")
        subprocess.run([python, "-I", "-B", "-m", module, "build", "--kinds", "skill", "topic"],
                       env=dict(os.environ, CDS_INST_DIR=root, VB_INDEX_DIR=str(stage)), check=True)
    man = json.loads((stage / mirror).read_text(encoding="utf-8"))
    required = "doc" if spectre else "skill"
    if not isinstance(man, dict) or not isinstance(man.get("kinds"), dict) or not man["kinds"].get(required):
        raise ValueError(f"no {required.upper()} entries built")
    if spectre and man["kinds"].get("skill"):
        raise ValueError("unexpected SKILL entries in Spectre index")
    if man.get("roots") is None or any(man["roots"].get(k) != v for k, v in identity["source_roots"].items()):
        raise ValueError("unexpected Cadence document roots")
    if fingerprint(Path(root), identity["spectre_tag" if spectre else "ic_tag"]) != identity:
        raise ValueError("installation changed during indexing")
    man.update(identity, generation=uuid.uuid4().hex)
    # Keep a copy inside the same SQLite snapshot used by strict searches.
    with closing(sqlite3.connect(stage / db)) as con:
        con.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        con.execute("PRAGMA journal_mode=DELETE")
        con.execute("SELECT title FROM entries WHERE entries MATCH ? LIMIT 1", (required,))
        con.execute("CREATE TABLE IF NOT EXISTS index_metadata(key TEXT PRIMARY KEY,value TEXT)")
        con.execute("INSERT OR REPLACE INTO index_metadata(key,value) VALUES ('manifest',?)", (json.dumps(man),))
        con.commit()
        con.execute("VACUUM")
    (stage / mirror).write_text(json.dumps(man, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

def publish(source, dest, identity):
    # Stage on the destination filesystem, including when the cache is in /tmp
    # and the index lives on NFS. Replace the DB last, restoring the old mirror
    # on failure. A reader crossing either rename must verify both generations.
    with tempfile.TemporaryDirectory(dir=dest, prefix=".publish-") as tmp:
        stage = Path(tmp)
        for name in (db, mirror):
            shutil.copyfile(source / name, stage / name)
            (stage / name).chmod(0o644)
        if not matches(stage, identity):
            raise ValueError("staged index and manifest disagree")
        old = stage / "previous"
        if (dest / mirror).exists():
            shutil.copyfile(dest / mirror, old)
            old.chmod(0o644)
        (stage / mirror).replace(dest / mirror)
        try:
            (stage / db).replace(dest / db)
        except BaseException:
            if old.exists():
                old.replace(dest / mirror)
            else:
                (dest / mirror).unlink()
            raise

def build_index(root, tag):
    checked_dir(output)
    checked_dir(cache)
    base = checked_dir(output / index_dir)
    target = checked_dir(base / tag) if by_version == "true" else base
    for directory in {base, target}:
        if directory.stat().st_mode & 0o055 != 0o055:
            directory.chmod(directory.stat().st_mode | 0o055)
    cached = checked_dir(cache / f"{index_dir}-{tag}")
    for directory, kind in ((cached, "cache"), (target, "index")):
        for name in (db, mirror):
            path = directory / name
            if path.is_symlink():
                raise ValueError(f"refusing symlinked {kind} file: {path}")
            if path.exists() and not path.is_file():
                raise ValueError(f"invalid {kind} file: {path}")
    identity = fingerprint(root, tag)
    if rebuild != "true" and matches(target, identity):
        log(f"unchanged Cadence index at {target}")
        return
    if rebuild == "true" or not matches(cached, identity):
        with tempfile.TemporaryDirectory(dir="/tmp", prefix="ns-cadence-idx.") as tmp:
            build(Path(tmp), identity)
            publish(Path(tmp), cached, identity)
    else:
        log(f"reusing cached Cadence index from {cached}")
    publish(cached, target, identity)
    log(f"Cadence index ready at {target}")

installs = {}
for candidate in map(Path, candidates):
    if not (candidate / ("doc" if spectre else "doc/finder/SKILL")).is_dir():
        continue
    tag = candidate.name
    if not re.fullmatch(family + r"[0-9][A-Za-z0-9._-]*", tag):
        sys.exit(f"invalid {family} tag for {candidate}")
    root = candidate.resolve(strict=True)
    if installs.setdefault(tag, root) != root:
        sys.exit(f"conflicting installations for {tag}: {installs[tag]} and {root}")
    if all_installed != "true":
        break
if not installs:
    tree = "Spectre doc" if spectre else "Cadence doc/finder/SKILL"
    log(f"no local {tree} tree found; skipping prebuilt index")
elif subprocess.run([python, "-I", "-B", "-c", f"import {module}"], stderr=subprocess.DEVNULL).returncode:
    log(f"{module} not available in {python}; skipping prebuilt index")
else:
    failed = False
    for tag, root in installs.items():
        try:
            build_index(root, tag)
        except (OSError, ValueError, sqlite3.Error, subprocess.CalledProcessError) as exc:
            print(f"build-cadence-index: error: {tag}: {exc}", file=sys.stderr)
            failed = True
    sys.exit(int(failed))
PY
