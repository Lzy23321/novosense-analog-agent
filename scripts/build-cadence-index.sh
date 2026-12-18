#!/usr/bin/env bash
set -euo pipefail

# Build and cache shared read-only SQLite FTS5 indexes for installed Cadence
# SKILL (.fnd) and documentation trees (zero writes at query time; NFS-safe).

unset LD_LIBRARY_PATH LD_PRELOAD
export PYTHONDONTWRITEBYTECODE=1

log() { printf 'build-cadence-index: %s\n' "$*"; }
die() { printf 'build-cadence-index: error: %s\n' "$*" >&2; exit 1; }
usage() {
  cat <<'HELP'
Usage: build-cadence-index.sh --output DIR --cache DIR --python BIN [options]
  --cds-dir DIR       One IC installation (default: CDS_INST_DIR or first known installation)
  --by-version        Build cadence-index/<IC tag>/search.sqlite instead of cadence-index/search.sqlite
  --all-installed     Build all IC versions under /apps/Cadence and /eda/cadence (implies --by-version)
  --cds-dirs DIR,...  With --all-installed, scan only these comma-separated IC installations
  --rebuild           Ignore cached indexes
  -h, --help          Show this help
HELP
}

output=
cache=
python_bin=
cds_dir=
cds_dirs=
rebuild=false
by_version=false
all_installed=false

while (($#)); do
  case $1 in
    --output|--cache|--python|--cds-dir|--cds-dirs)
      [[ -n ${2:-} && $2 != --* ]] || die "$1 requires a value"
      case $1 in
        --output) output=$2 ;;
        --cache) cache=$2 ;;
        --python) python_bin=$2 ;;
        --cds-dir) cds_dir=$2 ;;
        --cds-dirs) cds_dirs=$2 ;;
      esac
      shift 2 ;;
    --by-version) by_version=true; shift ;;
    --all-installed) all_installed=true; by_version=true; shift ;;
    --rebuild) rebuild=true; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown option: $1" ;;
  esac
done

[[ -z $cds_dir || $all_installed == false ]] || die "--cds-dir conflicts with --all-installed"
[[ -z $cds_dirs || $all_installed == true ]] || die "--cds-dirs requires --all-installed"
[[ $cds_dirs != ,* && $cds_dirs != *, && $cds_dirs != *,,* ]] || die "empty entry in --cds-dirs"
[[ -n $output && -n $cache && -n $python_bin ]] || die "--output, --cache, and --python are required"
[[ -f $python_bin && -x $python_bin ]] || die "python binary not executable: $python_bin"

if [[ $all_installed == true ]]; then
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

build_index() (
  local cds_dir=$1 ic_tag=$2 stage
  local cache_dir="$cache/cadence-index-$ic_tag" index_root="$output/cadence-index" target_dir="$output/cadence-index"
  if [[ $by_version == true ]]; then target_dir+="/$ic_tag"; fi
  local check_p norm_p
  for check_p in "$output" "$cache" "$index_root" "$cache_dir" "$target_dir"; do
    norm_p=${check_p%/}
    [[ -n $norm_p ]] || norm_p=/
    [[ ! -L $norm_p ]] || die "refusing symlinked path: $check_p"
  done
  mkdir -p -- "$cache_dir" "$target_dir"
  for check_p in "$index_root" "$cache_dir" "$target_dir"; do
    norm_p=${check_p%/}
    [[ -n $norm_p ]] || norm_p=/
    [[ -d $norm_p && ! -L $norm_p ]] || die "invalid directory path: $check_p"
  done
  chmod 755 -- "$index_root" "$target_dir"

  [[ ! -L "$cache_dir/search.sqlite" && ! -L "$cache_dir/manifest.json" ]] ||
    die "refusing symlinked cache file in $cache_dir"

  if [[ $rebuild == true || ! -f "$cache_dir/search.sqlite" || ! -f "$cache_dir/manifest.json" ]]; then
    log "building read-only FTS5 index for $cds_dir (skill + topic)..."
    stage=$(mktemp -d /tmp/ns-cadence-idx.XXXXXX)
    trap 'rm -rf -- "$stage"' EXIT
    CDS_INST_DIR="$cds_dir" VB_INDEX_DIR="$stage" \
      "$python_bin" -I -B -m virtuoso_bridge.unified_search build --kinds skill topic
    # Convert WAL -> DELETE so the single-file DB is readable on read-only NFS.
    "$python_bin" -I -B - "$stage/search.sqlite" <<'PY'
import sqlite3, sys
con = sqlite3.connect(sys.argv[1])
con.execute("PRAGMA wal_checkpoint(TRUNCATE)")
con.execute("PRAGMA journal_mode=DELETE")
con.execute("VACUUM")
con.commit()
con.close()
PY
    mv -f -- "$stage/search.sqlite" "$cache_dir/search.sqlite"
    mv -f -- "$stage/manifest.json" "$cache_dir/manifest.json"
  else
    log "reusing cached Cadence index from $cache_dir"
  fi

  local tmp_db tmp_man
  tmp_db=$(mktemp -- "$target_dir/.search.sqlite.tmp.XXXXXX")
  tmp_man=$(mktemp -- "$target_dir/.manifest.json.tmp.XXXXXX")
  trap 'rm -rf -- "${stage:-}" "${tmp_db:-}" "${tmp_man:-}"' EXIT
  cp -f -- "$cache_dir/search.sqlite" "$tmp_db"
  chmod 644 -- "$tmp_db"
  # Enrich old cache manifests on publication too, without rebuilding the database.
  "$python_bin" -I -B - "$cache_dir/manifest.json" "$tmp_man" "$ic_tag" "$cds_dir" <<'PY'
import json, sys
from pathlib import Path
source, target, tag, cds_dir = sys.argv[1:]
manifest = json.loads(Path(source).read_text(encoding="utf-8"))
manifest.setdefault("ic_tag", tag)
manifest.setdefault("cds_dir", cds_dir)
Path(target).write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
PY
  chmod 644 -- "$tmp_man"
  mv -fT -- "$tmp_db" "$target_dir/search.sqlite"
  tmp_db=""
  mv -fT -- "$tmp_man" "$target_dir/manifest.json"
  tmp_man=""
  log "Cadence index ready at $target_dir ($(du -sh "$target_dir/search.sqlite" | awk '{print $1}'))"
)

declare -A built=()
found=false
for candidate in "${candidates[@]}"; do
  [[ -d "$candidate/doc/finder/SKILL" ]] || continue
  ic_tag=$(basename -- "$candidate" | LC_ALL=C tr -cd 'A-Za-z0-9._-')
  [[ -n $ic_tag && $ic_tag != . && $ic_tag != .. ]] || die "invalid IC tag for $candidate"
  if [[ $found == false ]]; then
    if ! "$python_bin" -I -B -c "import virtuoso_bridge.unified_search" >/dev/null 2>&1; then
      log "virtuoso_bridge.unified_search not available in $python_bin; skipping prebuilt index"
      exit 0
    fi
    found=true
  fi
  if [[ -n ${built[$ic_tag]:-} ]]; then
    log "skipping duplicate $ic_tag at $candidate (already built from ${built[$ic_tag]})"
    continue
  fi
  build_index "$candidate" "$ic_tag"
  built[$ic_tag]=$candidate
  if [[ $all_installed == false ]]; then break; fi
done
if [[ $found == false ]]; then
  log "no local Cadence doc/finder/SKILL tree found; skipping prebuilt index"
fi
