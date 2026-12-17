#!/usr/bin/env bash
set -euo pipefail

# Build and cache a shared read-only SQLite FTS5 index for installed Cadence
# SKILL (.fnd) and documentation trees (zero writes at query time; NFS-safe).

unset LD_LIBRARY_PATH LD_PRELOAD
export PYTHONDONTWRITEBYTECODE=1

log() { printf 'build-cadence-index: %s\n' "$*"; }
die() { printf 'build-cadence-index: error: %s\n' "$*" >&2; exit 1; }

output=
cache=
python_bin=
cds_dir="${CDS_INST_DIR:-}"
rebuild=false

while (($#)); do
  case $1 in
    --output) output=${2:?}; shift 2 ;;
    --cache) cache=${2:?}; shift 2 ;;
    --python) python_bin=${2:?}; shift 2 ;;
    --cds-dir) cds_dir=${2:?}; shift 2 ;;
    --rebuild) rebuild=true; shift ;;
    *) die "unknown option: $1" ;;
  esac
done

[[ -n $output && -n $cache && -n $python_bin ]] || die "--output, --cache, and --python are required"
[[ -x $python_bin ]] || die "python binary not executable: $python_bin"

if [[ -z $cds_dir ]]; then
  for cand in /apps/Cadence/IC261 /apps/Cadence/IC251 /apps/Cadence/IC231 /apps/Cadence/IC618.320 /apps/Cadence/IC618               /eda/cadence/IC261 /eda/cadence/IC231 /eda/cadence/IC618; do
    if [[ -d "$cand/doc/finder/SKILL" ]]; then
      cds_dir=$cand
      break
    fi
  done
fi

if [[ -z $cds_dir || ! -d "$cds_dir/doc/finder/SKILL" ]]; then
  log "no local Cadence doc/finder/SKILL tree found; skipping prebuilt index"
  exit 0
fi

if ! "$python_bin" -I -B -c "import virtuoso_bridge.unified_search" >/dev/null 2>&1; then
  log "virtuoso_bridge.unified_search not available in $python_bin; skipping prebuilt index"
  exit 0
fi

ic_tag=$(basename -- "$cds_dir" | tr -cd 'A-Za-z0-9._-')
cache_dir="$cache/cadence-index-$ic_tag"
target_dir="$output/cadence-index"
mkdir -p -- "$cache_dir" "$target_dir"

if [[ $rebuild == true || ! -f "$cache_dir/search.sqlite" || ! -f "$cache_dir/manifest.json" ]]; then
  log "building read-only FTS5 index for $cds_dir (skill + doc + topic)..."
  stage=$(mktemp -d /tmp/ns-cadence-idx.XXXXXX)
  trap 'rm -rf -- "${stage:-}"' EXIT
  CDS_INST_DIR="$cds_dir" VB_INDEX_DIR="$stage" \
    "$python_bin" -m virtuoso_bridge.unified_search build --kinds skill topic
  # Convert WAL -> DELETE journal mode so the single-file DB is cleanly readable on 0555/0444 read-only NFS.
  "$python_bin" - "$stage/search.sqlite" <<'PY'
import sqlite3, sys
con = sqlite3.connect(sys.argv[1])
con.execute("PRAGMA wal_checkpoint(TRUNCATE)")
con.execute("PRAGMA journal_mode=DELETE")
con.execute("VACUUM")
con.commit()
con.close()
PY
  rm -f -- "$stage/search.sqlite-wal" "$stage/search.sqlite-shm"
  mv -f -- "$stage/search.sqlite" "$cache_dir/search.sqlite"
  mv -f -- "$stage/manifest.json" "$cache_dir/manifest.json"
  rm -rf -- "$stage"
  trap - EXIT
else
  log "reusing cached Cadence index from $cache_dir"
fi

cp -f -- "$cache_dir/search.sqlite" "$target_dir/search.sqlite"
cp -f -- "$cache_dir/manifest.json" "$target_dir/manifest.json"
chmod 644 -- "$target_dir/search.sqlite" "$target_dir/manifest.json"
log "Cadence index ready at $target_dir ($(du -sh "$target_dir/search.sqlite" | awk '{print $1}'))"
