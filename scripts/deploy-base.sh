#!/usr/bin/env bash
set -Eeuo pipefail
unset LD_LIBRARY_PATH LD_PRELOAD NODE_OPTIONS NODE_PATH
umask 022

repo=$(cd -- "$(dirname -- "$(realpath -e -- "$0")")/.." && pwd -P)
source_dir="$repo/.runtime/base-dist"
prefix=/var/tmp/novosense-analog-agent-base
readonly_base=true
check=false

die() { printf 'deploy-base: %s\n' "$*" >&2; exit 1; }
log() { printf 'deploy-base: %s\n' "$*" >&2; }

while (( $# )); do
  case "$1" in
    --source|--prefix)
      [[ -n ${2:-} && $2 != --* ]] || die "$1 requires a directory"
      if [[ $1 == --source ]]; then source_dir=$2; else prefix=$2; fi
      shift 2
      ;;
    --readonly) readonly_base=true; shift ;;
    --writable) readonly_base=false; shift ;;
    --check) check=true; shift ;;
    -h|--help)
      printf '%s\n' 'Usage: deploy-base.sh [--source DIR] [--prefix DIR] [--readonly|--writable] [--check]' \
        'Deploys a read-only shared base by default.'
      exit 0
      ;;
    *) die "unknown argument: $1" ;;
  esac
done

resolved_source=$(realpath -e -- "$source_dir") || die "source directory does not exist: $source_dir"
source_dir=$resolved_source
[[ ! -L $(realpath -ms -- "$prefix") ]] || die "prefix is a symbolic link: $prefix"
prefix=$(realpath -m -- "$prefix")
[[ $prefix != / && $prefix != "$repo" && $repo != "$prefix/"* &&
   $prefix != "$repo/upstream" && $prefix != "$repo/upstream/"* ]] || die "unsafe prefix: $prefix"
[[ $prefix != "$source_dir" && $prefix != "$source_dir/"* && $source_dir != "$prefix/"* ]] ||
  die 'source and prefix must be separate directories'

has_marker() {
  local base=$1 marker="$1/manifest/BASE_MARKER"
  [[ -d $base && ! -L $base/manifest && -f $marker && ! -L $marker ]] &&
    grep -Fxq 'novosense-analog-agent-base' "$marker"
}

verify_plugin_sums() (
  cd -- "$1/plugins-offline"
  [[ -f SHA256SUMS && ! -L SHA256SUMS ]] || die 'missing plugins-offline/SHA256SUMS'
  sha256sum --check --strict --quiet SHA256SUMS
)

verify_links() {
  local root=$1 link target resolved
  while IFS= read -r -d '' link; do
    target=$(readlink -- "$link")
    [[ $target != /* ]] && resolved=$(realpath -e -- "$link") && [[ $resolved == "$root/"* ]] ||
      die "link is not relocatable: $link -> $target"
  done < <(find "$root" -type l -print0)
}

validate_prefix() {
  local entry
  [[ ! -L $prefix ]] || die "prefix is a symbolic link: $prefix"
  if [[ -e $prefix ]]; then
    [[ -d $prefix ]] || die "prefix is not a directory: $prefix"
    entry=$(find "$prefix" -mindepth 1 -maxdepth 1 -print -quit) ||
      die "cannot inspect prefix directory: $prefix"
    if [[ -n $entry ]]; then
      has_marker "$prefix" || die "refusing to replace an unmanaged directory: $prefix"
    fi
  fi
}

verify_permissions() {
  local base=$1 inaccessible writable path
  local executables=("$base/runtime/node/bin/node")
  if [[ -e $base/bin/novosense-dsh ]]; then executables+=("$base/bin/novosense-dsh"); fi
  for path in "${executables[@]}"; do
    [[ -f $path && -x $path && -n $(find -L "$path" -perm -111 -print -quit) ]] ||
      die "missing shared executable: $path"
  done
  inaccessible=$(find "$base" \( -type d ! -perm -555 -o -type f ! -perm -444 \) -print -quit)
  [[ -z $inaccessible ]] || die "base is not readable by all users: $inaccessible"
  if [[ $readonly_base == true ]]; then
    writable=$(find "$base" ! -type l -perm /222 -print -quit)
    [[ -z $writable ]] || die "read-only deployment contains a writable path: $writable"
  fi
}

has_marker "$source_dir" || die "source is missing a valid manifest/BASE_MARKER: $source_dir"
verify_links "$source_dir"
verify_plugin_sums "$source_dir"
validate_prefix
parent=$(dirname -- "$prefix")
mkdir -p -- "$parent"
# Lock the parent inode to serialize cooperating deployments without leaving a lock file.
exec {deploy_lock}<"$parent"
flock -x -w 30 "$deploy_lock" || die "timed out waiting to deploy $prefix"
validate_prefix

stage=$(mktemp -d -- "$parent/.novosense-base-deploy.XXXXXX")
copy="$stage/new"
previous="$stage/previous"
previous_mode=
switch_started=false
committed=false

cleanup() {
  local status=$?
  if [[ $committed == false ]]; then
    if [[ $switch_started == true && ! -e $copy && -d $prefix ]]; then
      if ! chmod u+w -- "$prefix" || ! mv -T -- "$prefix" "$copy"; then
        log "could not roll back $prefix; staging directory retained at $stage"
        return 1
      fi
    fi
    if [[ -d $previous ]]; then
      if ! mv -T -- "$previous" "$prefix"; then
        log "could not restore previous base at $previous"
        return 1
      fi
    fi
    if [[ -n $previous_mode && -d $prefix ]]; then
      chmod "$previous_mode" -- "$prefix" || status=1
    fi
  fi
  # Only the retired tree needs recursive owner write access before deletion.
  if [[ -d $previous ]]; then chmod -R u+w -- "$previous" || status=1; fi
  if [[ -d $copy ]]; then chmod -R u+w -- "$copy" || status=1; fi
  if ! rm -rf -- "$stage"; then
    log "could not remove staging directory: $stage"
    status=1
  fi
  return "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'log "failed at line $LINENO (exit $?)"' ERR

log "staging base for $prefix"
cp -a --no-preserve=ownership -- "$source_dir" "$copy"
has_marker "$copy" || die 'staged base is missing its marker'
verify_links "$copy"
verify_plugin_sums "$copy"
if [[ -f $copy/manifest/SHA256SUMS ]]; then
  (cd -- "$copy" && sha256sum --check --strict --quiet manifest/SHA256SUMS)
fi

chmod -R a+rX -- "$copy"
if [[ $readonly_base == true ]]; then
  chmod -R a-w -- "$copy"
else
  chmod -R u+w -- "$copy"
fi
verify_permissions "$copy"
if [[ $check == true && ! -x $copy/scripts/check-env.sh ]]; then
  die '--check requires the bundled scripts/check-env.sh'
fi

validate_prefix
# Moving a directory to another parent requires write access on the directory
# itself to update its '..' entry. Restore the old root mode if rollback is needed.
chmod u+w -- "$copy"
if [[ -d $prefix ]]; then
  previous_mode=$(stat -c %a -- "$prefix")
  chmod u+w -- "$prefix"
  mv -T -- "$prefix" "$previous"
fi
switch_started=true
mv -T -- "$copy" "$prefix"
if [[ $readonly_base == true ]]; then chmod a-w -- "$prefix"; fi
verify_permissions "$prefix"
timeout --kill-after=5s 30s "$prefix/runtime/node/bin/node" --version
if [[ $check == true ]]; then
  timeout --kill-after=5s 90s "$prefix/scripts/check-env.sh" --base "$prefix"
fi
committed=true
if [[ $readonly_base == true ]]; then
  log "read-only base ready at $prefix"
else
  log "writable base ready at $prefix"
fi
