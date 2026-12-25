#!/usr/bin/env bash
set -Eeuo pipefail
unset LD_LIBRARY_PATH LD_PRELOAD NODE_OPTIONS NODE_PATH
umask 022

script_dir=$(cd -- "$(dirname -- "$(realpath -e -- "$0")")" && pwd -P)
repo=$(cd -- "$script_dir/.." 2>/dev/null && pwd -P || printf '%s' "$script_dir")
source_dir=""
archive_file=""
prefix=/var/tmp/novosense-analog-agent-base
prefix_set=false
releases_dir=""
shared_dir=""
use_shared=true
sync_mode=prompt
original_args=("$@")
new_site=""
release_id=""
keep_count=5
stage_mode=false
promote_mode=false
promote_target=""
sync_only=false
rollback_mode=false
rollback_target=""
readonly_base=true
writable_set=false
check=false
tmp_link=""

# Initialize cleanup state before any trap is registered.
stage=""
copy=""
previous=""
previous_mode=""
moved_new_in_place=false
committed=false
extract_stage=""

die() { printf 'deploy-base: %s\n' "$*" >&2; exit 1; }
log() { printf 'deploy-base: %s\n' "$*" >&2; }

while (( $# )); do
  case "$1" in
    --source|--archive|--prefix|--releases-dir|--release-id|--keep|--shared-dir|--sync-builtin-skills)
      [[ -n ${2:-} && $2 != --* ]] || die "$1 requires a value"
      case "$1" in
        --source) source_dir=$2 ;;
        --archive) archive_file=$2 ;;
        --prefix) prefix=$2; prefix_set=true ;;
        --releases-dir) releases_dir=$2 ;;
        --release-id) release_id=$2 ;;
        --keep) keep_count=$2 ;;
        --shared-dir) shared_dir=$2 ;;
        --sync-builtin-skills) sync_mode=$2 ;;
      esac
      shift 2
      ;;
    --no-shared-dir) use_shared=false; shift ;;
    --stage) stage_mode=true; shift ;;
    --sync-only) sync_only=true; shift ;;
    --promote)
      promote_mode=true
      if (( $# >= 2 )) && [[ -n ${2:-} && $2 != --* ]]; then
        promote_target=$2
        shift 2
      else
        shift
      fi
      ;;
    --rollback)
      rollback_mode=true
      if (( $# >= 2 )) && [[ -n ${2:-} && $2 != --* ]]; then
        rollback_target=$2
        shift 2
      else
        shift
      fi
      ;;
    --readonly) readonly_base=true; writable_set=false; shift ;;
    --writable) readonly_base=false; writable_set=true; shift ;;
    --check) check=true; shift ;;
    -h|--help)
      cat <<'HELP'
Usage:
  Single-directory mode (classic):
    deploy-base.sh [--source DIR | --archive FILE.tar.gz] [--prefix DIR] [--readonly|--writable] [--check]

  Versioned releases mode (keeps N read-only versions + atomic current symlink):
    deploy-base.sh [--source DIR | --archive FILE.tar.gz] --releases-dir DIR [--release-id ID] [--keep 5] [--readonly|--writable] [--check]
                   [--shared-dir DIR | --no-shared-dir] [--sync-builtin-skills prompt|auto|skip] [--stage]
    Shared data defaults to ../dsh-shared beside DIR. First deployment initializes skills
    unless skipped. Upgrades prompt on a TTY, otherwise report changes without applying.
    --stage installs a read-only release and updates candidate -> releases/<id> without changing
    current or shared built-in skills, allowing pilot users to test before switching everyone.
    deploy-base.sh --releases-dir DIR --promote [RELEASE_ID] [--keep 5] [--shared-dir DIR | --no-shared-dir]
                   [--sync-builtin-skills prompt|auto|skip] [--check]
    deploy-base.sh --releases-dir DIR --rollback [RELEASE_ID] [--check]
HELP
      exit 0
      ;;
    *) die "unknown argument: $1" ;;
  esac
done

[[ $sync_mode == prompt || $sync_mode == auto || $sync_mode == skip ]] ||
  die '--sync-builtin-skills must be prompt, auto or skip'
[[ -z $shared_dir || $use_shared == true ]] || die 'cannot combine --shared-dir with --no-shared-dir'
[[ -z $shared_dir || -n $releases_dir ]] || die '--shared-dir requires --releases-dir'
mode_count=0
[[ $stage_mode == true ]] && ((mode_count += 1))
[[ $promote_mode == true ]] && ((mode_count += 1))
[[ $rollback_mode == true ]] && ((mode_count += 1))
(( mode_count <= 1 )) || die 'cannot combine --stage, --promote and --rollback'
[[ $stage_mode == false || -n $releases_dir ]] || die '--stage requires --releases-dir DIR'
[[ $writable_set == false || ( $stage_mode == false && $promote_mode == false ) ]] ||
  die '--stage and --promote require read-only releases; do not pass --writable'
[[ $sync_only == false || ( $promote_mode == true && -n $promote_target && $use_shared == true ) ]] ||
  die '--sync-only requires --promote RELEASE_ID with shared mode enabled'

valid_release_id() {
  LC_ALL=C bash -c '[[ $1 =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]]' _ "$1"
}

# A single coprocess owns every abstract socket for this deployment. The pipe
# closes on shell exit, including abnormal exits. Never scope these locks by UID.
lock_started=0
acquire_local_lock() {
  local target_dir=$1 lock_hash reply
  target_dir=$(realpath -m -- "$target_dir")
  lock_hash=$(printf '%s' "$target_dir" | sha256sum | cut -d ' ' -f 1)
  if [[ $lock_started == 0 ]]; then
    coproc LOCK_HOLDER {
      exec "$lock_node" --input-type=commonjs -e '
        const net = require("node:net");
        const input = require("node:readline").createInterface({ input: process.stdin });
        input.on("close", () => process.exit(0));
        input.on("line", key => {
          const server = net.createServer(s => s.destroy());
          server.once("error", error => { console.error(error.message); process.exit(1); });
          server.listen("\0novosense-deploy-" + key, () => console.log("locked"));
        });
      '
    }
    lock_started=1
    lock_in=${LOCK_HOLDER[1]}
    lock_out=${LOCK_HOLDER[0]}
  fi
  printf '%s\n' "$lock_hash" >&"$lock_in" &&
    IFS= read -r -t 30 reply <&"$lock_out" && [[ $reply == locked ]] ||
    die "unable to acquire deploy lock on $target_dir (another deployment may be running)"
}

admin_group=""
admin_gid=""
admin_uids=""
current_user=$(id -un)
declare -A site_vals=()

parse_site() {
  local site=$1 sline skey sval
  site_vals=()
  while IFS= read -r sline || [[ -n $sline ]]; do
    sline=${sline%$'\r'}
    sline="${sline#"${sline%%[![:space:]]*}"}"
    [[ $sline != export\ * ]] || sline=${sline#export }
    [[ $sline =~ ^([A-Z_][A-Z0-9_]*)[[:space:]]*=(.*)$ ]] || continue
    skey=${BASH_REMATCH[1]}; sval=${BASH_REMATCH[2]}
    sval="${sval#"${sval%%[![:space:]]*}"}"
    sval="${sval%"${sval##*[![:space:]]}"}"
    if [[ $sval == \"*\" || $sval == \'*\' ]]; then sval=${sval:1:${#sval}-2}; else sval=${sval%%[[:space:]]#*}; fi
    site_vals[$skey]=$sval
  done < "$site"
}

# Resolve all administrators in the same NSS enumeration used to detect
# primary members. A failed, empty or malformed enumeration cannot grant access.
verify_admin_group() {
  local requested=$1 admins=$2 group_line name gid members groups passwd_dump
  [[ $admins =~ ^[a-zA-Z0-9_.,[:space:]\$-]+$ ]] || die 'invalid NOVOSENSE_ADMIN_USERS'
  group_line=$(timeout 5s getent group "$requested") || die "NSS: unable to resolve group $requested"
  [[ $group_line != *$'\n'* && $group_line =~ ^([^:]+):[^:]*:([0-9]+):([^:]*)$ ]] ||
    die 'NSS: invalid group record'
  name=${BASH_REMATCH[1]}; gid=${BASH_REMATCH[2]}; members=${BASH_REMATCH[3]}
  [[ $gid =~ ^[1-9][0-9]{0,9}$ && $gid -lt 4294967295 && ( $requested == "$name" || $requested == "$gid" ) ]] ||
    die "invalid or unsafe administrator GID: $gid"
  [[ -z $members || $members =~ ^[a-zA-Z0-9_.,\$-]+$ ]] || die 'invalid NSS group membership'
  passwd_dump=$(timeout 5s getent passwd) || die "unable to enumerate NSS passwd via 'getent passwd'"
  groups=$(id -G) || die 'cannot obtain process groups'
  admin_uids=$(awk -F: -v gid="$gid" -v list="$admins" -v members="$members" -v me="$current_user" -v uid="$EUID" '
    function fail(msg) { print "deploy-base: " msg > "/dev/stderr"; bad = 1; exit 1 }
    BEGIN {
      n = split(list, a, /[ ,\t]+/)
      for (i = 1; i <= n; i++) if (a[i] != "") {
        if (a[i] !~ /^[a-zA-Z0-9_][a-zA-Z0-9._$-]*$/) fail("invalid administrator name")
        allowed[a[i]] = 1
      }
      n = split(members, a, ",")
      for (i = 1; i <= n; i++) {
        if (!(a[i] in allowed)) fail("non-admin user \047" a[i] "\047 in supplementary members")
        member[a[i]] = 1
      }
    }
    NF != 7 || $1 == "" || $3 !~ /^[0-9]+$/ || $4 !~ /^[0-9]+$/ || $3 >= 4294967295 || $4 >= 4294967295 { fail("malformed NSS passwd record") }
    $4 == gid {
      if (!($1 in allowed)) fail("non-admin user \047" $1 "\047 has primary GID " gid)
      member[$1] = 1
    }
    $1 in allowed {
      if ($1 in ids || $3 in seen) fail("ambiguous NSS administrator")
      seen[$3] = 1
      ids[$1] = $3
      next
    }
    { other[$3] = 1 }
    END {
      if (bad) exit 1
      if (!(me in member) || !(me in ids) || ids[me] != uid) fail("publisher must be in NOVOSENSE_ADMIN_USERS and the administrator group")
      for (user in allowed) {
        if (!(user in ids) || ids[user] in other) fail("unresolved or ambiguous administrator UID in NSS")
        printf "%s%s", sep, ids[user]
        sep = ","
      }
    }
  ' <<< "$passwd_dump") || die "refusing unsafe administrator group '$name'"
  [[ " $groups " == *" $gid "* ]] || die "current process is not in administrator group $name"
  [[ $name != root && $name != users && $name != staff && $name != analog ]] ||
    die "refusing public group $name"
  admin_gid=$gid
}

configure_admin_group() {
  admin_group=${site_vals[NOVOSENSE_ADMIN_GROUP]:-}
  if [[ -z $admin_group ]]; then
    admin_gid=""
    admin_uids=""
    return 0
  fi
  [[ $admin_group =~ ^[A-Za-z_][A-Za-z0-9._-]*$ ]] || die 'invalid NOVOSENSE_ADMIN_GROUP'
  [[ $readonly_base == true ]] || die 'administrator group releases must be read-only'
  verify_admin_group "$admin_group" "${site_vals[NOVOSENSE_ADMIN_USERS]:-}"
}

# On someone else's inode only verify. Even a no-op chmod/chgrp can return EPERM.
admin_owned() {
  local path=$1 uid gid mode
  [[ -n $admin_group && ! -L $path ]] || return 1
  read -r uid gid mode < <(stat -c '%u %g %a' -- "$path") || return 1
  [[ ,$admin_uids, == *",$uid,"* && $gid == "$admin_gid" && $((8#$mode & 002)) == 0 ]]
}

shared_mode() {
  local path=$1 expected=$2
  if [[ -O $path ]]; then
    if [[ $(stat -c %g -- "$path") != "$admin_gid" ]]; then chgrp -- "$admin_group" "$path"; fi
    if [[ $(stat -c %a -- "$path") != "$expected" ]]; then chmod "0$expected" -- "$path"; fi
  fi
  admin_owned "$path" && [[ $(stat -c %a -- "$path") == "$expected" ]] ||
    die "unsafe administrator ownership or mode (expected $admin_group $expected): $path"
}

has_marker() {
  local base=$1 marker="$1/manifest/BASE_MARKER"
  [[ -d $base && ! -L $base && ! -L $base/manifest && -f $marker && ! -L $marker ]] &&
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

verify_permissions() {
  local base=$1 inaccessible writable path
  local executables=("$base/runtime/node/bin/node")
  if [[ -e $base/bin/novalab || -e $base/bin/novalab-firefox ]]; then
    executables+=("$base/bin/novalab" "$base/bin/novalab-firefox")
    [[ ! -L $base/bin/novalab && ! -L $base/bin/novalab-firefox ]] ||
      die 'NovaLab launchers must be regular files'
    [[ $(readlink -- "$base/bin/novosense-dsh") == novalab &&
       $(readlink -- "$base/bin/novosense-firefox") == novalab-firefox ]] ||
      die 'missing or invalid NovaLab compatibility links'
  else
    executables+=("$base/bin/novosense-dsh")
  fi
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

verify_archive_sidecar() {
  local archive=$1 sidecar="$1.sha256" expected_name actual_digest
  if [[ -L $sidecar || ( -e $sidecar && ! -f $sidecar ) ]]; then
    die "refusing symlink or non-regular sha256 sidecar: $sidecar"
  fi
  [[ -f $sidecar ]] || return 0
  expected_name=$(basename -- "$archive")
  local line count=0 sidecar_hash="" sidecar_name=""
  while IFS= read -r line; do
    [[ -n $line ]] || continue
    ((count += 1))
    if [[ $line =~ ^([0-9a-fA-F]{64})[[:space:]]+\*?(.+)$ ]]; then
      sidecar_hash=${BASH_REMATCH[1],,}
      sidecar_name=${BASH_REMATCH[2]}
    else
      die "malformed sha256 sidecar line in $sidecar"
    fi
  done < "$sidecar"
  (( count == 1 )) || die "sha256 sidecar must contain exactly one entry: $sidecar"
  [[ $sidecar_name == "$expected_name" || $sidecar_name == "./$expected_name" ]] ||
    die "sha256 sidecar entry '$sidecar_name' does not match archive '$expected_name'"
  actual_digest=$(sha256sum -- "$archive" | awk '{print tolower($1)}')
  [[ $actual_digest == "$sidecar_hash" ]] || die "archive sha256 mismatch for $expected_name"
  log "verified archive checksum: $expected_name"
}

read_release_link() {
  local link=$1 mode=${2:-strict} raw id target
  [[ -L $link ]] || return 1
  raw=$(readlink -- "$link") || return 1
  [[ $raw == releases/* ]] || return 1
  id=${raw#releases/}
  valid_release_id "$id" || return 1
  if [[ $mode != format-only ]]; then
    target="$releases_root/$id"
    [[ -d $target && ! -L $target ]] || return 1
    has_marker "$target" || return 1
  fi
  printf '%s' "$id"
}

staged_record_file() {
  printf '%s/.staged-releases' "$releases_dir"
}

read_staged_ids() {
  local rec line
  rec=$(staged_record_file)
  STAGED_IDS=()
  [[ -e $rec || -L $rec ]] || return 0
  safe_file "$rec"
  while IFS= read -r line || [[ -n $line ]]; do
    line=${line%$'\r'}
    [[ -n $line ]] || continue
    valid_release_id "$line" || die "malformed entry in $rec: $line"
    STAGED_IDS["$line"]=1
  done < "$rec"
}

staged_record_digest() {
  local rec
  rec=$(staged_record_file)
  if [[ -f $rec && ! -L $rec ]]; then
    sha256sum -- "$rec" | awk '{print $1}'
  else
    printf 'none'
  fi
}

write_staged_ids() {
  local rec tmp id
  rec=$(staged_record_file)
  [[ ! -L $rec ]] || die "refusing symlink: $rec"
  if [[ -e $rec ]]; then safe_file "$rec"; fi
  tmp=$(mktemp -- "$releases_dir/.staged-releases.tmp.XXXXXX")
  for id in "${!STAGED_IDS[@]}"; do
    [[ -d "$releases_root/$id" && ! -L "$releases_root/$id" ]] || continue
    printf '%s\n' "$id"
  done | LC_ALL=C sort -u > "$tmp"
  if [[ -n $admin_group ]]; then
    chgrp -- "$admin_group" "$tmp"
    chmod 0664 -- "$tmp"
  else
    chmod 0644 -- "$tmp"
  fi
  mv -f -- "$tmp" "$rec"
}

mark_release_staged() {
  local id=$1
  read_staged_ids
  STAGED_IDS["$id"]=1
  write_staged_ids
}

mark_release_promoted() {
  local id=$1
  read_staged_ids
  unset 'STAGED_IDS[$id]'
  if [[ -e $(staged_record_file) ]]; then
    write_staged_ids
  fi
}

declare -A STAGED_IDS=()

prune_releases() {
  local keep_a=${1:-} keep_b=${2:-}
  local kept=0 rel_name rel retired _mtime
  local retained=() cleaned=() skipped=()
  local -A protected=()
  if [[ -n $keep_a ]]; then
    protected["$keep_a"]=1
    retained+=("$keep_a")
    ((kept += 1))
  fi
  if [[ -n $keep_b && -z ${protected["$keep_b"]+x} ]]; then
    protected["$keep_b"]=1
    retained+=("$keep_b")
    ((kept += 1))
  fi
  while IFS=$'\t' read -r -d '' _mtime rel_name; do
    [[ -n $rel_name ]] || continue
    valid_release_id "$rel_name" || continue
    rel="$releases_root/$rel_name"
    has_marker "$rel" || continue
    [[ -z ${protected["$rel_name"]+x} ]] || continue
    if (( kept < keep_count )); then
      retained+=("$rel_name")
      ((kept += 1))
      continue
    fi
    if [[ ! -O $rel ]]; then
      log "WARNING: skipping read-only release owned by another publisher: $rel_name"
      skipped+=("$rel_name")
      continue
    fi
    log "pruning old release beyond keep=$keep_count: $rel_name"
    # Retire from releases/ before opening directories for recursive removal.
    retired="$releases_root/.prune-$$-$rel_name"
    [[ ! -e $retired && ! -L $retired ]] || die "unsafe prune destination: $retired"
    mv -T -- "$rel" "$retired"
    find "$retired" -type d -exec chmod u+w -- {} +
    rm -rf -- "$retired"
    cleaned+=("$rel_name")
  done < <(find "$releases_root" -mindepth 1 -maxdepth 1 -type d ! -type l -printf '%T@\t%f\0' | sort -z -rn)
  if [[ -e $(staged_record_file) ]]; then
    read_staged_ids
    write_staged_ids
  fi
  log "keep: ${retained[*]:-none}; cleaned: ${cleaned[*]:-none}; skipped: ${skipped[*]:-none}"
}

verify_site_shared_alignment() {
  local site_path=$1 expected_root=$2
  local expected_key skey expected_sub actual_val expected_norm
  if [[ -n ${site_vals[NOVOSENSE_SHARED_DIR]:-} ]]; then
    actual_val=${site_vals[NOVOSENSE_SHARED_DIR]}
    [[ $actual_val == /* && $actual_val != *//* && $actual_val != *[\$\~\`]* && $actual_val != */../* && $actual_val != */.. && $actual_val != */./* && $actual_val != */. ]] ||
      die "site.env NOVOSENSE_SHARED_DIR must be a canonical static absolute path: '$actual_val'"
    [[ $actual_val == "$expected_root" ]] ||
      die "site.env path mismatch: NOVOSENSE_SHARED_DIR='$actual_val' != '$expected_root'; align $site_path, pass --shared-dir, or use --no-shared-dir"
  fi
  if [[ -n ${site_vals[NOVOSENSE_FEEDBACK_DIR]:-} ]]; then
    actual_val=${site_vals[NOVOSENSE_FEEDBACK_DIR]}
    [[ $actual_val == /* && $actual_val != *//* && $actual_val != *[\$\~\`]* && $actual_val != */../* && $actual_val != */.. && $actual_val != */./* && $actual_val != */. ]] ||
      die "site.env NOVOSENSE_FEEDBACK_DIR must be a canonical static absolute path: '$actual_val'"
    [[ $actual_val == "$expected_root/feedback" ]] ||
      die "site.env path mismatch: NOVOSENSE_FEEDBACK_DIR='$actual_val' != '$expected_root/feedback'; align $site_path, pass --shared-dir, or use --no-shared-dir"
  fi
  for expected_key in NOVOSENSE_SHARED_SKILLS_DIR:shared-skills NOVOSENSE_SKILL_SUBMISSIONS_DIR:skills-submissions NOVOSENSE_TELEMETRY_DIR:telemetry; do
    skey=${expected_key%%:*}
    expected_sub=${expected_key#*:}
    actual_val=${site_vals[$skey]:-}
    expected_norm="$expected_root/$expected_sub"
    [[ -n $actual_val ]] ||
      die "site.env is missing $skey (expected $expected_norm); align $site_path, pass --shared-dir, or use --no-shared-dir"
    [[ $actual_val == /* && $actual_val != *//* && $actual_val != *[\$\~\`]* && $actual_val != */../* && $actual_val != */.. && $actual_val != */./* && $actual_val != */. ]] ||
      die "site.env $skey must be a canonical static absolute path without dynamic variables, duplicate slashes or relative segments: '$actual_val'"
    [[ $actual_val == "$expected_norm" ]] ||
      die "site.env path mismatch: $skey='$actual_val' != '$expected_norm'; align $site_path, pass --shared-dir, or use --no-shared-dir"
  done
}

derive_shared_root_from_site() {
  local policy=$1 candidate_root="" skills_val=""
  [[ -f $policy ]] || return 1
  parse_site "$policy"
  if [[ -n ${site_vals[NOVOSENSE_SHARED_DIR]:-} ]]; then
    candidate_root=${site_vals[NOVOSENSE_SHARED_DIR]}
  elif [[ -n ${site_vals[NOVOSENSE_SHARED_SKILLS_DIR]:-} ]]; then
    skills_val=${site_vals[NOVOSENSE_SHARED_SKILLS_DIR]}
    [[ $skills_val == /*/shared-skills ]] ||
      die "cannot derive shared root from NOVOSENSE_SHARED_SKILLS_DIR='$skills_val' in $policy"
    candidate_root=${skills_val%/shared-skills}
  else
    return 1
  fi
  printf '%s' "$candidate_root"
}

# Preserve site-owned simulation data across releases. Only migrate permissions on
# the publisher's own inodes. Existing sites may predate simulation/ or history/.
prepare_simulation() {
  "$lock_node" --input-type=commonjs - "$shared_dir/simulation" "$admin_gid" "$admin_uids" "$stage_mode" "$sync_only" <<'NODE'
const fs = require('node:fs');
const { join } = require('node:path');
const [root, group, users, staged, syncOnly] = process.argv.slice(2);
const readonly = staged === 'true' || syncOnly === 'true';
const gid = Number(group);
const uid = process.getuid();
const admins = new Set(group ? users.split(',').map(Number) : [uid]);
const { O_RDONLY, O_DIRECTORY, O_NONBLOCK, O_NOFOLLOW } = fs.constants;

function visit(path, requiredDir = false) {
  let entry = fs.lstatSync(path, { throwIfNoEntry: false });
  if (!entry && requiredDir) {
    if (readonly) return;
    fs.mkdirSync(path, { mode: 0o700 });
    entry = fs.lstatSync(path);
  }
  if (!entry && !requiredDir) return; // A concurrent publisher already renamed this entry.
  const dir = entry.isDirectory();
  if (!dir && (requiredDir || !entry.isFile() || entry.nlink !== 1))
    throw Error('refusing symlink, hard link or invalid simulation entry: ' + path);
  const fd = fs.openSync(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | (dir ? O_DIRECTORY : 0));
  try {
    const st = fs.fstatSync(fd);
    if (entry.dev !== st.dev || entry.ino !== st.ino || (!dir && st.nlink !== 1) ||
        !admins.has(st.uid) || (st.mode & 0o002) || ((st.mode & 0o020) && (!group || st.gid !== gid)))
      throw Error('unsafe simulation ownership or mode: ' + path);
    const expected = dir ? (group ? 0o2775 : 0o755) : (group ? 0o664 : 0o644);
    if (!readonly && st.uid === uid) {
      if (group && st.gid !== gid) fs.fchownSync(fd, -1, gid);
      if ((st.mode & 0o7777) !== expected || (group && st.gid !== gid)) fs.fchmodSync(fd, expected);
    }
    const checked = fs.fstatSync(fd);
    const groupReadable = group && !dir && (checked.mode & 0o7777) === 0o644;
    if ((group && checked.gid !== gid) || (!groupReadable && (checked.mode & 0o7777) !== expected))
      throw Error('simulation ownership or mode needs migration: ' + path);
    if (dir) {
      // Pin the parent directory throughout traversal, even if it is renamed.
      const parent = '/proc/self/fd/' + fd;
      if (path === root) visit(join(parent, 'history'), true);
      for (const name of fs.readdirSync(parent)) {
        if (path !== root || name !== 'history') visit(join(parent, name));
      }
    }
  } finally { fs.closeSync(fd); }
}
visit(root, true);
NODE
}

validate_shared_site_readonly() {
  local candidate_shared=$1 release_site=${2:-}
  local parent_dir mode path live_site home_canon key
  local -A release_vals=()

  [[ $candidate_shared != *[$'\r\n']* ]] || die 'invalid shared-dir'
  shared_dir=$(canonicalize_safe_shared_dir "$candidate_shared") ||
    die "unsafe shared-dir (symlink or overlapping paths): $candidate_shared"
  home_canon=""
  [[ -z ${HOME:-} ]] || home_canon=$(realpath -m -- "$HOME")
  [[ $shared_dir != / && $shared_dir != "${HOME:-}" && ( -z $home_canon || $shared_dir != "$home_canon" ) &&
     $shared_dir != "$repo" &&
     $shared_dir != "$releases_dir" && $shared_dir != "$releases_dir/"* && $releases_dir != "$shared_dir/"* ]] ||
    die "unsafe shared-dir (symlink or overlapping paths): $shared_dir"
  if [[ -n $source_dir ]]; then
    [[ $shared_dir != "$source_dir" && $shared_dir != "$source_dir/"* && $source_dir != "$shared_dir/"* ]] ||
      die "unsafe shared-dir (symlink or overlapping paths): $shared_dir"
  fi

  acquire_local_lock "$shared_dir"

  [[ -d $shared_dir && ! -L $shared_dir ]] || die "shared directory does not exist or is invalid: $shared_dir"
  parent_dir=$(dirname -- "$shared_dir")
  while [[ ! -e $parent_dir ]]; do parent_dir=$(dirname -- "$parent_dir"); done
  for path in "$shared_dir/shared-skills" "$shared_dir/skills-submissions" "$shared_dir/telemetry" "$shared_dir/simulation" "$shared_dir/feedback" "$shared_dir/feedback/inbox" "$shared_dir/feedback/triage"; do
    [[ ! -L $path ]] || die "refusing symlink: $path"
  done
  live_site="$shared_dir/site.env"
  [[ ! -L $live_site && -f $live_site && $(stat -c %h -- "$live_site") == 1 ]] ||
    die "missing or unsafe site.env in shared directory: $live_site"
  mode=$(stat -c %a -- "$live_site")
  (( (8#$mode & 002) == 0 )) || die "unsafe world-writable site.env: $live_site"
  parse_site "$live_site"
  configure_admin_group
  safe_file "$live_site"

  mode=$(stat -c %a -- "$parent_dir")
  [[ -d $parent_dir ]] && {
    [[ ( -O $parent_dir || $(stat -c %u -- "$parent_dir") == 0 ) && ( $((8#$mode & 022)) == 0 || -k $parent_dir ) ]] ||
    admin_owned "$parent_dir"
  } || die "unsafe shared-dir parent: $parent_dir"

  if [[ -n $admin_group ]]; then
    for path in "$shared_dir" "$shared_dir/shared-skills"; do
      [[ -d $path && ! -L $path ]] || die "missing shared directory: $path"
      admin_owned "$path" && [[ $(stat -c %a -- "$path") == 2775 ]] ||
        die "unsafe shared directory ownership or mode (expected 2775): $path"
    done
    admin_owned "$live_site" && [[ $(stat -c %a -- "$live_site") == 664 ]] ||
      die "unsafe shared site.env ownership or mode (expected 664): $live_site"
    for path in "$shared_dir/feedback" "$shared_dir/feedback/triage"; do
      if [[ -e $path ]]; then
        [[ -d $path && ! -L $path ]] || die "invalid shared feedback directory: $path"
        admin_owned "$path" && [[ $(stat -c %a -- "$path") == 2775 ]] ||
          die "unsafe shared feedback directory ownership or mode (expected 2775): $path"
      fi
    done
    for path in "$shared_dir/skills-submissions" "$shared_dir/telemetry"; do
      [[ -d $path && ! -L $path ]] || die "missing shared dropbox directory: $path"
      local drop_uid drop_gid drop_mode
      read -r drop_uid drop_gid drop_mode < <(stat -c '%u %g %a' -- "$path") || die "cannot stat $path"
      [[ ,$admin_uids, == *",$drop_uid,"* && $drop_gid == "$admin_gid" && $drop_mode == 3777 ]] ||
        die "unsafe shared dropbox ownership, group or mode (expected 3777): $path"
    done
    if [[ -e $shared_dir/feedback/inbox ]]; then
      path="$shared_dir/feedback/inbox"
      [[ -d $path && ! -L $path ]] || die "invalid shared feedback inbox directory: $path"
      local fb_uid fb_gid fb_mode
      read -r fb_uid fb_gid fb_mode < <(stat -c '%u %g %a' -- "$path") || die "cannot stat $path"
      [[ ,$admin_uids, == *",$fb_uid,"* && $fb_gid == "$admin_gid" && $fb_mode == 3777 ]] ||
        die "unsafe shared feedback inbox ownership, group or mode (expected 3777): $path"
    fi
    if [[ -e $shared_dir/site-models.patch.yml || -L $shared_dir/site-models.patch.yml ]]; then
      safe_file "$shared_dir/site-models.patch.yml"
      admin_owned "$shared_dir/site-models.patch.yml" && [[ $(stat -c %a -- "$shared_dir/site-models.patch.yml") == 664 ]] ||
        die "unsafe shared site-models.patch.yml ownership or mode (expected 664): $shared_dir/site-models.patch.yml"
    fi
  else
    mode=$(stat -c %a -- "$live_site")
    (( (8#$mode & 022) == 0 )) || die "unsafe group/world-writable site.env: $live_site"
    for path in "$shared_dir" "$shared_dir/shared-skills"; do
      [[ -d $path && ! -L $path && -O $path ]] || die "not a publisher-owned shared directory: $path"
      mode=$(stat -c %a -- "$path")
      (( (8#$mode & 022) == 0 )) || die "unsafe writable shared directory: $path"
    done
    for path in "$shared_dir/feedback" "$shared_dir/feedback/triage"; do
      if [[ -e $path ]]; then
        [[ -d $path && ! -L $path && -O $path ]] || die "not a publisher-owned shared feedback directory: $path"
        mode=$(stat -c %a -- "$path")
        (( (8#$mode & 022) == 0 )) || die "unsafe writable shared feedback directory: $path"
      fi
    done
    for path in "$shared_dir/skills-submissions" "$shared_dir/telemetry"; do
      [[ -d $path && ! -L $path && -O $path ]] || die "missing or foreign shared dropbox directory: $path"
    done
    if [[ -e $shared_dir/feedback/inbox ]]; then
      [[ -d $shared_dir/feedback/inbox && ! -L $shared_dir/feedback/inbox && -O $shared_dir/feedback/inbox ]] ||
        die "invalid or foreign shared feedback inbox directory: $shared_dir/feedback/inbox"
      mode=$(stat -c %a -- "$shared_dir/feedback/inbox")
      [[ $mode == 1777 || $mode == 3777 ]] ||
        die "unsafe shared feedback inbox mode (expected 1777 or 3777): $shared_dir/feedback/inbox ($mode)"
    fi
  fi

  verify_site_shared_alignment "$live_site" "$shared_dir"

  if [[ -n $release_site ]]; then
    [[ -f $release_site && ! -L $release_site && $(stat -c %h -- "$release_site") == 1 ]] ||
      die "staged release is missing config/site.env: $release_site"
    local -A live_vals=()
    for key in "${!site_vals[@]}"; do live_vals[$key]=${site_vals[$key]}; done
    parse_site "$release_site"
    for key in "${!site_vals[@]}"; do release_vals[$key]=${site_vals[$key]}; done
    verify_site_shared_alignment "$release_site" "$shared_dir"
    # Restore live site_vals after checking release snapshot
    site_vals=()
    for key in "${!live_vals[@]}"; do site_vals[$key]=${live_vals[$key]}; done
    for key in NOVOSENSE_ADMIN_USERS NOVOSENSE_ADMIN_GROUP NOVOSENSE_SHARED_DIR NOVOSENSE_SHARED_SKILLS_DIR NOVOSENSE_SKILL_SUBMISSIONS_DIR NOVOSENSE_TELEMETRY_DIR NOVOSENSE_FEEDBACK_DIR NOVOSENSE_FASTHUB_URL NOVOSENSE_SITE_MODELS_PATCH NOVOSENSE_EDA_PROFILES NOVOSENSE_EDA_PROFILE; do
      if [[ ${live_vals[$key]:-} != "${release_vals[$key]:-}" ]]; then
        die "security-sensitive site.env drift for $key between $live_site and staged $release_site; re-run --stage before --promote"
      fi
    done
  fi
}

prepare_feedback_dirs() {
  local path
  for path in "$shared_dir/feedback" "$shared_dir/feedback/inbox" "$shared_dir/feedback/triage"; do
    [[ ! -L $path ]] || die "refusing symlink: $path"
  done
  if [[ -n $admin_group ]]; then
    for path in "$shared_dir/feedback" "$shared_dir/feedback/triage"; do
      owned_directory "$path" 2775
    done
  else
    for path in "$shared_dir/feedback" "$shared_dir/feedback/triage"; do
      owned_directory "$path" 0755
    done
  fi
  if [[ ! -d $shared_dir/feedback/inbox ]]; then
    configure_dropbox_dir "$shared_dir/feedback/inbox"
  fi
}

configure_dropbox_dir() {
  local path=$1 current_user
  current_user=$(id -un)
  local -a acl_users=("$current_user")
  local -A acl_seen=(["$current_user"]=1)
  local raw_admins="${site_vals[NOVOSENSE_ADMIN_USERS]:-}" admin_entry
  raw_admins=${raw_admins//,/ }
  for admin_entry in $raw_admins; do
    [[ $admin_entry =~ ^[A-Za-z_][A-Za-z0-9._-]*$ ]] || continue
    [[ -z ${acl_seen[$admin_entry]:-} ]] || continue
    if id -u -- "$admin_entry" >/dev/null 2>&1; then
      acl_users+=("$admin_entry")
      acl_seen[$admin_entry]=1
    else
      log "WARNING: NOVOSENSE_ADMIN_USERS entry '$admin_entry' not found on this host; skipping ACL entry."
    fi
  done

  local access_acl="" default_acl="" u
  for u in "${acl_users[@]}"; do
    access_acl+="${access_acl:+,}u:${u}:rwx"
    default_acl+="${default_acl:+,}u:${u}:r-x"
  done
  local full_access_acl="u::rwx,g::rwx,o::rwx,${access_acl},m::rwx"
  local full_default_acl="u::rwx,${default_acl},g::---,o::---,m::r-x"

  local setfacl_err="" acl_supported facl_out expected_csv dir_gid
  [[ ! -L $path ]] || die "refusing symlink: $path"
  if [[ ! -e $path ]]; then mkdir -m 0700 -- "$path"; fi
  [[ -d $path ]] || die "not a directory: $path"
  if [[ -n $admin_group ]]; then
    if [[ -O $path ]]; then
      if command -v setfacl >/dev/null; then
        if ! setfacl_err=$(LC_ALL=C setfacl -b -k -- "$path" 2>&1); then
          acl_unavailable "$setfacl_err" || die "failed to clear administrator ACL on $path: $setfacl_err"
        fi
      fi
      if [[ $(stat -c %g -- "$path") != "$admin_gid" ]]; then chgrp -- "$admin_group" "$path"; fi
      chmod 3777 -- "$path"
    fi
    [[ ,$admin_uids, == *",$(stat -c %u -- "$path"),"* && $(stat -c %g -- "$path") == "$admin_gid" &&
       $(stat -c %a -- "$path") == 3777 ]] || die "unsafe sticky administrator directory: $path"
    if command -v getfacl >/dev/null; then
      if facl_out=$(LC_ALL=C getfacl -cp -- "$path" 2>&1); then
        if grep -Eq '^(default:|user:[^:]|group:[^:])' <<<"$facl_out"; then
          die "unexpected inherited or named ACL on $path; ask its owner to migrate it"
        fi
      else
        acl_unavailable "$facl_out" || die "failed to verify ACL on $path: $facl_out"
      fi
    fi
    return 0
  fi
  [[ -O $path ]] || die "not a publisher-owned directory: $path"
  acl_supported=yes
  if ! command -v setfacl >/dev/null; then
    acl_supported=no
  elif ! setfacl_err=$(LC_ALL=C setfacl --set="$full_access_acl" -- "$path" 2>&1); then
    if acl_unavailable "$setfacl_err"; then
      acl_supported=no
    else
      [[ -z $setfacl_err ]] || printf '%s\n' "$setfacl_err" >&2
      die "failed to configure administrator access ACL on $path"
    fi
  elif ! setfacl_err=$(LC_ALL=C setfacl -d --set="$full_default_acl" -- "$path" 2>&1); then
    if acl_unavailable "$setfacl_err"; then
      acl_supported=no
    else
      [[ -z $setfacl_err ]] || printf '%s\n' "$setfacl_err" >&2
      die "failed to configure default administrator read ACL on $path"
    fi
  fi

  if [[ $acl_supported == no ]]; then
    dir_gid=$(stat -c %g -- "$path")
    verify_admin_group "$dir_gid" "$(IFS=,; printf '%s' "${acl_users[*]}")"
    log "WARNING: filesystem at $path does not support POSIX ACL or setfacl is missing; verified private/admin group (gid $dir_gid), applying mode 3777 (SGID + sticky)."
    chmod 3777 -- "$path" ||
      die "failed to configure verified SGID+sticky (3777) fallback on $path"
    [[ $(stat -c %a -- "$path" 2>/dev/null) == 3777 && $(stat -c %g -- "$path" 2>/dev/null) == "$dir_gid" ]] ||
      die "failed to verify mode 3777 and group gid $dir_gid on $path after NFSv3 fallback"
    return 0
  fi

  command -v getfacl >/dev/null || die 'setfacl and getfacl are required to verify default administrator ACL'
  chmod 01777 -- "$path"
  facl_out=$(getfacl -p -- "$path" 2>/dev/null) || die "failed to verify ACL on $path"
  expected_csv=$(IFS=,; printf '%s' "${acl_users[*]}")
  for u in "${acl_users[@]}"; do
    awk -F: -v user="$u" '$1 == "default" && $2 == "user" && $3 == user && $4 ~ /^r-x([[:space:]]|$)/ { found = 1 } END { exit !found }' <<<"$facl_out" ||
      die "ACL verification failed on $path (missing exact default:user:${u}:r-x)"
  done
  awk -F: -v csv="$expected_csv" '
    BEGIN { n = split(csv, a, ","); for (i = 1; i <= n; i++) ok[a[i]] = 1 }
    $1 == "user" && $2 != "" && !($2 in ok) { bad = 1 }
    $1 == "default" && $2 == "user" && $3 != "" && !($3 in ok) { bad = 1 }
    END { exit bad }
  ' <<<"$facl_out" || die "ACL verification failed on $path (unexpected stale user ACL entry remains)"
  grep -Eq '^default:group::---' <<<"$facl_out" ||
    die "ACL verification failed on $path (missing default:group::---)"
  grep -Eq '^default:other::---' <<<"$facl_out" ||
    die "ACL verification failed on $path (missing default:other::---)"
}

owned_directory() {
  local path=$1 mode=$2
  [[ ! -L $path ]] || die "refusing symlink: $path"
  if [[ ! -e $path ]]; then mkdir -m 0700 -- "$path"; fi
  [[ -d $path ]] || die "not a directory: $path"
  if [[ -n $admin_group && $mode == 2775 ]]; then
    shared_mode "$path" "$mode"
  else
    [[ -O $path ]] || die "not a publisher-owned directory: $path"
    chmod "0$mode" -- "$path"
  fi
}

safe_file() {
  [[ ! -L $1 && ( ! -e $1 || ( -f $1 && $(stat -c %h -- "$1") == 1 ) ) ]] &&
    { [[ ! -e $1 || -O $1 ]] || admin_owned "$1"; } ||
    die "refusing symlink, hard link or unsafe file: $1"
}

# Allow root-owned system mount symlinks (e.g. /nashome -> /home) in ancestor paths,
# while rejecting raw .. traversal, any user-owned symlink, chained unsafe targets, or leaf symlinks.
canonicalize_safe_shared_dir() {
  local raw=$1 path cur rest seg pdir pmode target hops=0
  [[ -n $raw && $raw != *[$'\r\n"$\\']* ]] || return 1
  # Reject raw parent-directory traversal before any lexical normalization.
  [[ "/$raw/" != *"/../"* ]] || return 1
  if [[ $raw == /* ]]; then
    path=$raw
  else
    path="$PWD/$raw"
    [[ "/$path/" != *"/../"* ]] || return 1
  fi
  path=$(realpath -ms -- "$path")
  [[ -n $path && $path == /* ]] || return 1

  while :; do
    (( ++hops <= 16 )) || return 1
    [[ ! -L $path ]] || return 1
    cur=""
    rest=${path#/}
    local followed=0
    while [[ -n $rest ]]; do
      if [[ $rest == */* ]]; then
        seg=${rest%%/*}
        rest=${rest#*/}
      else
        seg=$rest
        rest=""
      fi
      cur+="/$seg"
      if [[ -L $cur ]]; then
        # Leaf symlink is always rejected; only root-owned ancestor symlinks in safe root dirs are allowed.
        [[ -n $rest ]] || return 1
        pdir=$(dirname -- "$cur")
        pmode=$(stat -c %a -- "$pdir" 2>/dev/null || printf '777')
        [[ $(stat -c %u -- "$cur" 2>/dev/null || printf '1') == 0 &&
           $(stat -c %u -- "$pdir" 2>/dev/null || printf '1') == 0 &&
           ( $((8#$pmode & 022)) == 0 || -k $pdir ) ]] || return 1
        target=$(readlink -- "$cur") || return 1
        [[ -n $target && $target != *[$'\r\n"$\\']* ]] || return 1
        if [[ $target == /* ]]; then
          path="$target/$rest"
        else
          path="$pdir/$target/$rest"
        fi
        path=$(realpath -ms -- "$path")
        [[ -n $path && $path == /* ]] || return 1
        followed=1
        break
      fi
    done
    (( followed == 0 )) && break
  done

  [[ -n $path && $path == /* && ! -L $path && $path != *[$'\r\n"$\\']* && $(realpath -m -- "$path") == "$path" ]] || return 1
  printf '%s' "$path"
}

acl_unavailable() {
  [[ $1 != *$'\n'* && $1 =~ :[[:space:]]*(Operation\ not\ supported|Not\ supported)[[:space:]]*$ ]]
}


sync_builtin_skills() {
  local defaults="$prefix/skills-default" root="$shared_dir/shared-skills" retry
  [[ ! -L $defaults && ! -L $defaults/current && ! -L $root/current && ! -L $root/backup && ! -L $root/registry.json ]] ||
    die 'refusing symlink in shared or default skills'
  if [[ $sync_mode == skip || ! -d $defaults/current ]]; then
    log '跳过内置 Skill 同步（skip 或底座未提供 skills-default/current）'
    return
  fi
  if [[ $promote_mode == true ]]; then
    printf -v retry '%q ' bash "$0" --releases-dir "$releases_dir" --promote "$target_id" --shared-dir "$shared_dir" --sync-only --sync-builtin-skills auto
  else
    printf -v retry '%q ' bash "$0" "${original_args[@]}" --sync-builtin-skills auto
  fi
  # fd 3 is the original stdin. The standalone offline installer supplies its program on fd 0.
  "$prefix/runtime/node/bin/node" --input-type=commonjs - "$prefix" "$root" "$sync_mode" "$retry" "${admin_group:+$admin_gid}" "$admin_uids" 3<&0 <<'NODE'
const fs = require('node:fs');
const { join } = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const [base, root, mode, retry, gidArg, uidList] = process.argv.slice(2);
const gid = Number(gidArg), admins = new Set(uidList.split(',').map(Number));
const defaults = join(base, 'skills-default');
const source = join(defaults, 'current'), current = join(root, 'current'), backup = join(root, 'backup');
const registry = join(root, 'registry.json');
const builtinManifest = join(root, '.builtin-manifest.json');
const index = 'ns-index';
const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });
const log = message => console.error('deploy-base: ' + message);
function check(file, directory, optional = false) {
  const s = stat(file);
  if (!s && optional) return false;
  if (!s || !(directory ? s.isDirectory() : s.isFile() && s.nlink === 1))
    throw Error('refusing symlink, hard link, foreign owner or invalid type: ' + file);
  const inDefaults = file === defaults || file.startsWith(defaults + '/');
  const inShared = gid && (file === root || file.startsWith(root + '/'));
  if (inDefaults) {
    const ownerOk = gid ? admins.has(s.uid) : s.uid === process.getuid();
    if (!ownerOk || (s.mode & 0o002) || (gid && (s.mode & 0o222)))
      throw Error('refusing foreign or writable default skill source: ' + file);
    return true;
  }
  if (inShared) {
    if (!admins.has(s.uid) || s.gid !== gid || (s.mode & 0o002))
      throw Error('refusing symlink, hard link, foreign owner or invalid type: ' + file);
    if (directory && (s.mode & 0o7777) !== 0o2775)
      throw Error('shared directory must be migrated to mode 2775: ' + file);
    return true;
  }
  if (s.uid !== process.getuid())
    throw Error('refusing symlink, hard link, foreign owner or invalid type: ' + file);
  return true;
}
// Only brand-new staging objects are writable here. Never chmod a live
// object owned by a different publisher, including the previous backup.
function prepareCreated(file) {
  const s = stat(file);
  if (s.uid !== process.getuid() || !(s.isDirectory() || (s.isFile() && s.nlink === 1)))
    throw Error('invalid staged skill object: ' + file);
  if (gid && s.gid !== gid) fs.chownSync(file, -1, gid);
  const mode = s.isDirectory() ? (gid ? 0o2775 : 0o755)
    : (s.mode & 0o111) ? (gid ? 0o775 : 0o755) : (gid ? 0o664 : 0o644);
  fs.chmodSync(file, mode);
  check(file, s.isDirectory());
  if (s.isDirectory()) for (const name of fs.readdirSync(file)) prepareCreated(join(file, name));
}
function writeShared(file, value) {
  fs.writeFileSync(file, value, { flag: 'wx' });
  prepareCreated(file);
}
function createSharedDir(dir) {
  fs.mkdirSync(dir);
  prepareCreated(dir);
}
function walk(dir, rel = '', files = []) {
  check(join(dir, rel), true);
  for (const name of fs.readdirSync(join(dir, rel))) {
    const file = join(rel, name);
    if (stat(join(dir, file)).isDirectory()) walk(dir, file, files);
    else {
      check(join(dir, file), false);
      files.push(file);
    }
  }
  return files;
}
function digest(dir) {
  const hash = createHash('sha256');
  for (const rel of walk(dir).sort()) {
    const content = createHash('sha256').update(fs.readFileSync(join(dir, rel))).digest('hex');
    hash.update(rel).update('\0').update(content);
  }
  return hash.digest('hex');
}
function readRegistry(path) {
  const rows = check(path, false, true) ? JSON.parse(fs.readFileSync(path, 'utf8')) : [];
  if (!Array.isArray(rows) || rows.some(row => !row || typeof row.name !== 'string'))
    throw Error('invalid skill registry: ' + path);
  return new Map(rows.map(row => [row.name, row]));
}
function readBuiltinManifest(path) {
  if (!check(path, false, true)) return null;
  const parsed = JSON.parse(fs.readFileSync(path, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || !parsed.skills || typeof parsed.skills !== 'object' || Array.isArray(parsed.skills))
    throw Error('invalid built-in skill manifest: ' + path);
  return parsed.skills;
}
function confirm() {
  if (mode === 'auto') return true;
  if (!require('node:tty').isatty(3)) {
    log('非交互终端，未修改线上技能。同步命令：' + retry);
    return false;
  }
  process.stderr.write('同步以上新增和变更的内置 Skill？[y/N] ');
  const answer = Buffer.alloc(128);
  return /^y(es)?$/i.test(answer.toString('utf8', 0, fs.readSync(3, answer)).trim());
}
function copySkill(from, to) {
  fs.cpSync(from, to, { recursive: true });
  prepareCreated(to);
}
function writeIndex(dir, rows, names, stagedDir) {
  const description = '公司共享技能总目录（按模拟 IC 领域分类，收录未直接列在常驻菜单中的按需/专项技能，如深度技能评测 ns-skill-creator 及各团队沉淀的设计、仿真、版图、脚本与报告规范）。当当前任务未命中常驻核心技能，或用户想查找/复用公司已有经验与规范时，先加载本目录，再用 read() 按条目绝对路径读取目标技能。';
  const header = '---\nname: ns-index\ndescription: ' + description +
    '\nmetadata:\n  title: 公司技能总目录\n  category: script-util\n  tier: core\n  author: Novosense\n---\n';
  const categories = { 'circuit-design': '电路设计', 'sim-verify': '仿真验证', 'layout-phys': '版图',
    'eda-tool': 'EDA工具', 'script-util': '脚本效率', 'report-flow': '报告规范', 'other': '其他' };
  const skillCategory = name => {
    const raw = rows.get(name)?.category;
    if (Object.hasOwn(categories, raw)) return raw;
    const candidates = stagedDir ? [join(stagedDir, name, 'SKILL.md'), join(current, name, 'SKILL.md')] : [join(current, name, 'SKILL.md')];
    for (const skillFile of candidates) {
      if (!check(skillFile, false, true)) continue;
      try {
        const text = fs.readFileSync(skillFile, 'utf8');
        const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] || '';
        const inlineMeta = /(?:^|\n)metadata:[ \t]*\{([^\n}]*)\}/.exec(fm)?.[1];
        const blockMeta = /(?:^|\n)metadata:[ \t]*\r?\n((?:[ \t]+[^\n]*\n?)*)/.exec(fm)?.[1];
        const val = inlineMeta
          ? /(?:^|,)[ \t]*category[ \t]*:[ \t]*['"]?([a-z0-9-]+)['"]?/.exec(inlineMeta)?.[1]
          : blockMeta
            ? /(?:^|\n)[ \t]+category[ \t]*:[ \t]*['"]?([a-z0-9-]+)['"]?/.exec(blockMeta)?.[1]
            : undefined;
        if (val && Object.hasOwn(categories, val)) return val;
        break;
      } catch {}
    }
    return 'other';
  };
  const intro = '# 公司技能总目录\n\n' + description + '\n';
  let body = intro;
  for (const [key, title] of Object.entries(categories)) {
    body += '\n## ' + title + '\n';
    const group = names.filter(name => {
      const row = rows.get(name);
      return name !== 'ns-skill-creator-lite' && row?.tier !== 'core' && skillCategory(name) === key;
    });
    for (const name of group) {
      const title = rows.get(name)?.title;
      body += '- /' + name + (title ? ' · ' + String(title).replace(/\s+/g, ' ') : '') +
        '\n  ' + join(current, name, 'SKILL.md') + '\n';
    }
    if (!group.length) body += '暂无\n';
  }
  createSharedDir(dir);
  if (Array.from(body).length > 6000) {
    createSharedDir(join(dir, 'references'));
    writeShared(join(dir, 'references/catalog.md'), body);
    body = intro + '完整分类目录见 references/catalog.md。\n';
  }
  writeShared(join(dir, 'SKILL.md'), header + body);
}

// GNU mv on Rocky 8 cannot exchange nonempty directories. Use the bundled Python
// binding to glibc when available. NFSv3 lacks RENAME_EXCHANGE, so retain a
// reversible pair of same-filesystem renames under the publication lock there.
function exchange(a, b) {
  const python = join(base, 'runtime/python/bin/python3.11');
  if (!fs.existsSync(python)) return false;
  const result = spawnSync(python, ['-I', '-B', '-c', `
import ctypes, errno, os, sys
libc = ctypes.CDLL(None, use_errno=True)
if not hasattr(libc, 'renameat2'): sys.exit(2)
if libc.renameat2(-100, os.fsencode(sys.argv[1]), -100, os.fsencode(sys.argv[2]), 2):
    code = ctypes.get_errno()
    if code in (errno.ENOSYS, errno.EINVAL, errno.EOPNOTSUPP): sys.exit(2)
    raise OSError(code, os.strerror(code))
`, a, b], { encoding: 'utf8' });
  if (result.status === 2) return false;
  if (result.status !== 0) throw Error('cannot exchange ' + b + ': ' + result.stderr);
  return true;
}
function publish(added, modified, names, initial, managedHashes) {
  const bundled = readRegistry(join(defaults, 'registry.json')), rows = readRegistry(registry);
  const prevRows = new Map(rows);
  const changed = [...added, ...modified];
  const updatedAt = new Date().toISOString();
  for (const name of changed) {
    rows.set(name, { ...(bundled.get(name) ?? { name, version: '1', author: 'Novosense' }), updatedAt });
  }
  const stage = fs.mkdtempSync(join(root, '.deploy-'));
  const undo = [];
  function move(from, to) {
    fs.renameSync(from, to);
    undo.push(() => fs.renameSync(to, from));
  }
  function replace(from, to) {
    if (stat(to)?.isFile()) {
      // File rename replaces atomically even on NFSv3.
      const saved = join(stage, 'old-' + undo.length);
      fs.copyFileSync(to, saved);
      prepareCreated(saved);
      fs.renameSync(from, to);
      undo.push(() => fs.renameSync(saved, to));
      return;
    }
    if (stat(to)) {
      if (exchange(from, to)) {
        undo.push(() => { if (!exchange(from, to)) throw Error('cannot restore ' + to); });
        return;
      }
      move(to, join(stage, 'old-' + undo.length));
    }
    move(from, to);
  }
  let clean = true;
  try {
    const next = join(stage, 'current');
    if (initial) {
      copySkill(source, next);
      // Also seed any auxiliary files shipped alongside current and registry.json.
      for (const name of fs.readdirSync(defaults)) {
        if (name === 'current' || name === 'registry.json' || stat(join(root, name))) continue;
        const aux = join(stage, 'aux');
        copySkill(join(defaults, name), aux);
        move(aux, join(root, name));
      }
    } else {
      createSharedDir(next);
      for (const name of changed) copySkill(join(source, name), join(next, name));
    }
    if (!check(join(next, index), true, true)) writeIndex(join(next, index), rows, names, next);
    const manifest = join(stage, 'registry.json');
    writeShared(manifest, JSON.stringify([...rows.values()].sort((a,b) => a.name.localeCompare(b.name)), null, 2) + '\n');
    const provenanceFile = join(stage, '.builtin-manifest.json');
    const sortedSkills = {};
    for (const key of Object.keys(managedHashes).sort()) sortedSkills[key] = { sha256: managedHashes[key] };
    writeShared(provenanceFile, JSON.stringify({ version: 1, updatedAt, skills: sortedSkills }, null, 2) + '\n');
    if ((gid || modified.length) && !stat(backup)) createSharedDir(backup);
    for (const name of modified) {
      const prev = name + '.prev', dest = join(backup, prev), prevMeta = dest + '.json';
      if (check(dest, true, true)) walk(dest);
      const hasPrevMeta = check(prevMeta, false, true);
      copySkill(join(current, name), join(stage, prev));
      replace(join(stage, prev), dest);
      const prevRow = prevRows.get(name);
      if (prevRow) {
        const stagedMeta = join(stage, prev + '.json');
        writeShared(stagedMeta, JSON.stringify(prevRow, null, 2) + '\n');
        replace(stagedMeta, prevMeta);
      } else if (hasPrevMeta) {
        move(prevMeta, join(stage, 'stale-meta-' + undo.length));
      }
    }
    if (initial) move(next, current);
    else for (const name of [...changed, index]) replace(join(next, name), join(current, name));
    replace(manifest, registry);
    replace(provenanceFile, builtinManifest);
  } catch (error) {
    clean = false;
    for (const restore of undo.reverse()) restore();
    clean = true;
    throw error;
  } finally {
    if (clean) fs.rmSync(stage, { recursive: true, force: true });
    else log('恢复未完成，已保留现场：' + stage);
  }
}
function sync() {
  if (stat(join(root, '.skill-hub-publication'))) throw Error('技能中心有未完成的发布，请先完成或恢复');
  check(root, true);
  const initial = !check(current, true, true);
  check(backup, true, true);
  check(registry, false, true);
  const prevManaged = readBuiltinManifest(builtinManifest);
  walk(defaults);
  const names = new Set(initial ? [] : fs.readdirSync(current));
  for (const name of names) {
    check(join(current, name), true);
  }
  if (names.delete(index)) walk(join(current, index));
  const added = [], modified = [], conflicts = [];
  const managedHashes = {};
  let unchanged = 0;
  for (const name of fs.readdirSync(source).sort()) {
    if (name === index) continue;
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) throw Error('invalid built-in skill: ' + name);
    check(join(source, name), true);
    const srcHash = digest(join(source, name));
    if (!names.has(name)) {
      added.push(name);
      managedHashes[name] = srcHash;
      continue;
    }
    const curHash = digest(join(current, name));
    if (srcHash === curHash) {
      unchanged++;
      managedHashes[name] = srcHash;
      continue;
    }
    const prevEntry = prevManaged !== null && Object.hasOwn(prevManaged, name) ? prevManaged[name] : null;
    const isUnmodifiedBuiltin = Boolean(prevEntry && typeof prevEntry.sha256 === 'string' && prevEntry.sha256 === curHash);
    if (isUnmodifiedBuiltin) {
      modified.push(name);
      managedHashes[name] = srcHash;
    } else {
      conflicts.push(name);
    }
  }
  const custom = names.size - modified.length - unchanged - conflicts.length;
  log('内置 Skill SHA-256：新增 (added) ' + (added.join(', ') || '无') + '；变更 (modified) ' +
    (modified.join(', ') || '无') + '；冲突跳过 (conflict) ' + (conflicts.join(', ') || '无') +
    '；跳过相同 (unchanged) ' + unchanged + '；保留自定义 (custom) ' + custom);
  if (conflicts.length) {
    log('以下内置 Skill 与线上已有自定义或来源不明的公司技能同名，已保留线上版本未覆盖：' + conflicts.join(', '));
  }
  if (!initial && !added.length && !modified.length) {
    // Seed provenance manifest on legacy sites only for built-ins already proven byte-identical.
    if (prevManaged === null && Object.keys(managedHashes).length > 0) {
      const sortedSkills = {};
      for (const key of Object.keys(managedHashes).sort()) sortedSkills[key] = { sha256: managedHashes[key] };
      const tmpManifest = join(root, '.builtin-manifest.tmp.' + process.pid);
      writeShared(tmpManifest, JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), skills: sortedSkills }, null, 2) + '\n');
      fs.renameSync(tmpManifest, builtinManifest);
    }
    return;
  }
  if (!initial && !confirm()) return;
  publish(added, modified, [...names, ...added].sort(), initial, managedHashes);
  log(initial ? '已初始化默认公司技能' : '已同步内置 Skill、registry.json 和 ns-index');
}
// Same Linux abstract socket as Skill Hub, shared by the administrator UI and deployer.
const server = require('node:net').createServer(socket => socket.destroy());
const key = createHash('sha256').update(fs.realpathSync(root)).digest('hex');
server.listen('\0novosense-skill-write-' + key, () => {
  try { sync(); } finally { server.close(); }
});
NODE
}


remove_temp_dir() {
  local dir=$1 attempt
  [[ -n $dir && -d $dir ]] || return 0
  chmod -R u+w -- "$dir" 2>/dev/null || true
  for attempt in 1 2 3; do
    if rm -rf -- "$dir" 2>/dev/null; then
      return 0
    fi
    (( attempt < 3 )) && sleep 0.2
  done
  rm -rf -- "$dir"
}

cleanup_all() {
  local status=$?
  trap - ERR
  local restore_failed=false
  if [[ -n $new_site ]]; then rm -f -- "$new_site" || status=1; fi
  if [[ -n $tmp_link ]]; then rm -f -- "$tmp_link" || status=1; fi
  if [[ -n $stage ]]; then
    if [[ ( -d $previous || $moved_new_in_place == true ) && $committed == false ]]; then
      log "restoring previous base at $prefix"
      if [[ ( $moved_new_in_place == true || -d $previous ) && -d $prefix ]]; then
        chmod -R u+w -- "$prefix" || status=1
        rm -rf -- "$prefix" || { status=1; restore_failed=true; }
      fi
      if [[ -d $previous && $restore_failed == false ]]; then
        if ! mv -T -- "$previous" "$prefix"; then
          log "CRITICAL: failed to restore previous base from $previous; keeping staging directory $stage"
          status=1
          restore_failed=true
        fi
      fi
      if [[ $restore_failed == false && -n $previous_mode && -d $prefix ]]; then
        chmod "$previous_mode" -- "$prefix" || status=1
      fi
    fi
    if [[ $restore_failed == false ]]; then
      if [[ -d $previous ]]; then chmod -R u+w -- "$previous" 2>/dev/null || true; fi
      if [[ -d $copy ]]; then chmod -R u+w -- "$copy" 2>/dev/null || true; fi
      if ! remove_temp_dir "$stage"; then
        if [[ $committed == true ]]; then
          log "WARNING: release committed, but temporary staging directory is still busy (e.g. NFS silly-rename); remove later: $stage"
        else
          log "could not remove staging directory: $stage"
          status=1
        fi
      fi
    fi
  fi
  if [[ -n $extract_stage && -d $extract_stage ]]; then
    if ! remove_temp_dir "$extract_stage"; then
      if [[ $committed == true ]]; then
        log "WARNING: release committed, but temporary unpack directory is still busy (e.g. NFS silly-rename); remove later: $extract_stage"
      else
        log "could not remove temporary unpack directory: $extract_stage"
        status=1
      fi
    fi
  fi
  return "$status"
}
trap cleanup_all EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'log "failed at line $LINENO (exit $?)"' ERR

# Handle --rollback mode directly with lock and pre-switch validation
if [[ $rollback_mode == true ]]; then
  [[ -n $releases_dir ]] || die '--rollback requires --releases-dir DIR'
  [[ -z $source_dir && -z $archive_file ]] || die '--rollback cannot be combined with --source or --archive'
  [[ ! -L $(realpath -ms -- "$releases_dir") ]] || die "releases-dir must not be a symlink: $releases_dir"
  releases_dir=$(realpath -e -- "$releases_dir") || die "releases-dir does not exist: $releases_dir"
  releases_root="$releases_dir/releases"
  current_link="$releases_dir/current"
  candidate_link="$releases_dir/candidate"
  [[ -d $releases_root && ! -L $releases_root ]] || die "invalid releases directory: $releases_root"

  current_id=""
  if [[ -L $current_link ]]; then
    current_id=$(read_release_link "$current_link") || die "invalid current symlink: $current_link"
  elif [[ -e $current_link ]]; then
    die "current is not a symlink: $current_link"
  fi
  candidate_id=""
  if [[ -L $candidate_link ]]; then
    candidate_id=$(read_release_link "$candidate_link" format-only) || die "invalid candidate symlink: $candidate_link"
    if [[ -e $releases_root/$candidate_id || -L $releases_root/$candidate_id ]]; then
      [[ -d $releases_root/$candidate_id && ! -L $releases_root/$candidate_id ]] && has_marker "$releases_root/$candidate_id" ||
        die "invalid candidate target directory: $releases_root/$candidate_id"
    fi
  elif [[ -e $candidate_link ]]; then
    die "candidate is not a symlink: $candidate_link"
  fi

  if [[ -n $current_id && -f $releases_root/$current_id/config/site.env && ! -L $releases_root/$current_id/config/site.env ]]; then
    parse_site "$releases_root/$current_id/config/site.env"
    configure_admin_group
  fi
  read_staged_ids
  staged_digest_before=$(staged_record_digest)

  if [[ -n $rollback_target ]]; then
    valid_release_id "$rollback_target" || die "invalid release id: $rollback_target"
    target_id=$rollback_target
  else
    target_id=""
    while IFS=$'\t' read -r -d '' _mtime cand_name; do
      [[ -n $cand_name && $cand_name != "$current_id" && $cand_name != "$candidate_id" ]] || continue
      [[ -z ${STAGED_IDS["$cand_name"]+x} ]] || continue
      valid_release_id "$cand_name" || continue
      if has_marker "$releases_root/$cand_name"; then
        target_id=$cand_name
        break
      fi
    done < <(find "$releases_root" -mindepth 1 -maxdepth 1 -type d ! -type l -printf '%T@\t%f\0' | sort -z -rn)
    [[ -n $target_id ]] || die "no previous release found to roll back to in $releases_root (current=${current_id:-none})"
  fi

  target_dir="$releases_root/$target_id"
  [[ -d $target_dir && ! -L $target_dir ]] || die "rollback target is not a real directory: $target_dir"
  has_marker "$target_dir" || die "target release is missing a valid BASE_MARKER: $target_dir"
  target_inode=$(stat -c %d:%i -- "$target_dir")
  verify_links "$target_dir"
  verify_plugin_sums "$target_dir"
  verify_permissions "$target_dir"
  [[ -f $target_dir/manifest/SHA256SUMS && ! -L $target_dir/manifest/SHA256SUMS ]] ||
    die "target release is missing manifest/SHA256SUMS: $target_dir"
  (cd -- "$target_dir" && sha256sum --check --strict --quiet manifest/SHA256SUMS)
  if [[ -f $target_dir/config/site.env && ! -L $target_dir/config/site.env ]]; then
    parse_site "$target_dir/config/site.env"
    configure_admin_group
  fi
  [[ -O $target_dir ]] || admin_owned "$target_dir" || die "refusing foreign-owned rollback target: $target_dir"

  lock_node="$target_dir/runtime/node/bin/node"
  acquire_local_lock "$releases_dir"
  [[ ! -L $target_dir && $(stat -c %d:%i -- "$target_dir") == "$target_inode" ]] || die 'rollback target changed; retry'
  [[ ( -z $current_id && ! -e $current_link && ! -L $current_link ) ||
     ( -L $current_link && $(readlink -- "$current_link") == "releases/$current_id" ) ]] ||
    die 'current changed during rollback selection; retry'
  [[ ( -z $candidate_id && ! -e $candidate_link && ! -L $candidate_link ) ||
     ( -L $candidate_link && $(readlink -- "$candidate_link") == "releases/$candidate_id" ) ]] ||
    die 'candidate changed during rollback selection; retry'
  [[ $(staged_record_digest) == "$staged_digest_before" ]] ||
    die 'staged release history changed during rollback selection; retry'

  verify_links "$target_dir"
  verify_plugin_sums "$target_dir"
  verify_permissions "$target_dir"
  (cd -- "$target_dir" && sha256sum --check --strict --quiet manifest/SHA256SUMS)

  for candidate in "$current_id" "$target_id"; do
    [[ -n $candidate ]] || continue
    valid_release_id "$candidate" || die "invalid release id: $candidate"
    policy="$releases_root/$candidate/config/site.env"
    [[ ! -L $releases_root/$candidate && ! -L $releases_root/$candidate/config && ! -L $policy ]] ||
      die 'invalid release configuration symlink'
    if [[ -e $policy ]]; then
      [[ -f $policy && $(stat -c %h -- "$policy") == 1 ]] || die 'unsafe site.env in release'
      parse_site "$policy"
      configure_admin_group
      if [[ -n $admin_group ]]; then
        for path in "$releases_dir" "$releases_root"; do
          admin_owned "$path" && [[ $(stat -c %a -- "$path") == 2775 ]] || die "unsafe release root: $path"
        done
      fi
    fi
  done
  timeout --kill-after=5s 30s "$target_dir/runtime/node/bin/node" --version
  if [[ $check == true ]]; then
    [[ -x $target_dir/scripts/check-env.sh ]] || die '--check requires the bundled scripts/check-env.sh'
    timeout --kill-after=5s 90s "$target_dir/scripts/check-env.sh" --base "$target_dir"
  fi

  tmp_link="$releases_dir/.current.tmp.$$"
  ln -s "releases/$target_id" "$tmp_link"
  mv -Tf -- "$tmp_link" "$current_link"
  tmp_link=""
  mark_release_promoted "$target_id"
  log "rolled back current -> releases/$target_id (previous=${current_id:-none})"
  exit 0
fi

# Handle --promote mode directly with lock, pre-switch validation, read-only shared site verification, skill sync and prune
if [[ $promote_mode == true ]]; then
  [[ -n $releases_dir ]] || die '--promote requires --releases-dir DIR'
  [[ -z $source_dir && -z $archive_file ]] || die '--promote cannot be combined with --source or --archive'
  [[ $prefix_set == false ]] || die 'cannot combine --prefix with --promote'
  [[ -z $release_id ]] || die 'use --promote RELEASE_ID instead of --release-id'
  [[ $keep_count =~ ^[1-9][0-9]*$ ]] || die "--keep must be a positive integer: $keep_count"
  [[ ! -L $(realpath -ms -- "$releases_dir") ]] || die "releases-dir must not be a symlink: $releases_dir"
  releases_dir=$(realpath -e -- "$releases_dir") || die "releases-dir does not exist: $releases_dir"
  releases_root="$releases_dir/releases"
  current_link="$releases_dir/current"
  candidate_link="$releases_dir/candidate"
  [[ -d $releases_root && ! -L $releases_root ]] || die "invalid releases directory: $releases_root"

  current_id=""
  if [[ -L $current_link ]]; then
    current_id=$(read_release_link "$current_link") || die "invalid current symlink: $current_link"
  elif [[ -e $current_link ]]; then
    die "current is not a symlink: $current_link"
  fi
  candidate_id=""
  if [[ -L $candidate_link ]]; then
    candidate_id=$(read_release_link "$candidate_link") || die "invalid candidate symlink: $candidate_link"
  elif [[ -e $candidate_link ]]; then
    die "candidate is not a symlink: $candidate_link"
  fi
  if [[ -n $promote_target ]]; then
    valid_release_id "$promote_target" || die "invalid release id: $promote_target"
    target_id=$promote_target
  else
    [[ -n $candidate_id ]] || die "no staged candidate found in $releases_dir; run --stage first or specify --promote RELEASE_ID"
    target_id=$candidate_id
  fi

  if [[ $sync_only == true ]]; then
    [[ -n $current_id && $target_id == "$current_id" ]] ||
      die "release $target_id is no longer active as current (current=${current_id:-none}); refusing stale skill sync"
  elif [[ $target_id == "$current_id" ]]; then
    die "release $target_id is already active as current (use --promote $target_id --sync-only --sync-builtin-skills auto to sync built-in skills)"
  fi

  target_dir="$releases_root/$target_id"
  [[ -d $target_dir && ! -L $target_dir ]] || die "promote target is not a real directory: $target_dir"
  has_marker "$target_dir" || die "target release is missing a valid BASE_MARKER: $target_dir"
  target_inode=$(stat -c %d:%i -- "$target_dir")
  verify_links "$target_dir"
  verify_plugin_sums "$target_dir"
  verify_permissions "$target_dir"
  [[ -f $target_dir/manifest/SHA256SUMS && ! -L $target_dir/manifest/SHA256SUMS ]] ||
    die "target release is missing manifest/SHA256SUMS: $target_dir"
  (cd -- "$target_dir" && sha256sum --check --strict --quiet manifest/SHA256SUMS)
  if [[ -f $target_dir/config/site.env && ! -L $target_dir/config/site.env ]]; then
    parse_site "$target_dir/config/site.env"
    configure_admin_group
  fi
  [[ -O $target_dir ]] || admin_owned "$target_dir" || die "refusing foreign-owned promote target: $target_dir"

  lock_node="$target_dir/runtime/node/bin/node"
  acquire_local_lock "$releases_dir"
  [[ ! -L $target_dir && $(stat -c %d:%i -- "$target_dir") == "$target_inode" ]] || die 'promote target changed; retry'
  [[ ( -z $current_id && ! -e $current_link && ! -L $current_link ) ||
     ( -L $current_link && $(readlink -- "$current_link") == "releases/$current_id" ) ]] ||
    die 'current changed during promote selection; retry'
  [[ ( -z $candidate_id && ! -e $candidate_link && ! -L $candidate_link ) ||
     ( -L $candidate_link && $(readlink -- "$candidate_link") == "releases/$candidate_id" ) ]] ||
    die 'candidate changed during promote selection; retry'

  verify_links "$target_dir"
  verify_plugin_sums "$target_dir"
  verify_permissions "$target_dir"
  (cd -- "$target_dir" && sha256sum --check --strict --quiet manifest/SHA256SUMS)

  any_group_managed=false
  target_derived_shared=""
  for rel_check in "$current_id" "$target_id"; do
    [[ -n $rel_check ]] || continue
    valid_release_id "$rel_check" || die "invalid release id: $rel_check"
    policy="$releases_root/$rel_check/config/site.env"
    [[ ! -L $releases_root/$rel_check && ! -L $releases_root/$rel_check/config && ! -L $policy ]] ||
      die 'invalid release configuration symlink'
    if [[ -e $policy ]]; then
      [[ -f $policy && $(stat -c %h -- "$policy") == 1 ]] || die 'unsafe site.env in release'
      parse_site "$policy"
      if [[ -n ${site_vals[NOVOSENSE_ADMIN_GROUP]:-} ]]; then
        any_group_managed=true
      fi
      configure_admin_group
      if [[ -n $admin_group ]]; then
        for path in "$releases_dir" "$releases_root"; do
          admin_owned "$path" && [[ $(stat -c %a -- "$path") == 2775 ]] || die "unsafe release root: $path"
        done
      fi
      if [[ $rel_check == "$target_id" ]]; then
        target_derived_shared=$(derive_shared_root_from_site "$policy" || true)
      fi
    fi
  done

  if [[ $use_shared == false ]]; then
    [[ $any_group_managed == false ]] || die 'cannot disable sharing on a group-managed site'
    [[ -z $target_derived_shared ]] || die 'staged release is configured for a shared site; omit --no-shared-dir when promoting'
  fi

  timeout --kill-after=5s 30s "$target_dir/runtime/node/bin/node" --version
  if [[ $check == true ]]; then
    [[ -x $target_dir/scripts/check-env.sh ]] || die '--check requires the bundled scripts/check-env.sh'
    timeout --kill-after=5s 90s "$target_dir/scripts/check-env.sh" --base "$target_dir"
  fi

  if [[ $use_shared == true ]]; then
    explicit_shared=$shared_dir
    if [[ -n $explicit_shared && -n $target_derived_shared ]]; then
      canon_explicit=$(canonicalize_safe_shared_dir "$explicit_shared") ||
        die "unsafe shared-dir (symlink or overlapping paths): $explicit_shared"
      canon_derived=$(canonicalize_safe_shared_dir "$target_derived_shared") ||
        die "unsafe derived shared-dir in staged site.env: $target_derived_shared"
      [[ $canon_explicit == "$canon_derived" ]] ||
        die "--shared-dir '$canon_explicit' does not match staged release shared root '$canon_derived'"
    fi
    resolved_shared=${explicit_shared:-${target_derived_shared:-$(dirname -- "$releases_dir")/dsh-shared}}
    if [[ -n $explicit_shared || -n $target_derived_shared || $any_group_managed == true || -e $resolved_shared || -L $resolved_shared ]]; then
      validate_shared_site_readonly "$resolved_shared" "$target_dir/config/site.env"
      prepare_simulation
      if [[ $sync_only == false ]]; then
        prepare_feedback_dirs
      fi
      prefix="$target_dir"
      sync_builtin_skills
    else
      log '跳过内置 Skill 同步（未启用共享目录）'
    fi
  fi

  if [[ $sync_only == true ]]; then
    log "已为当前正式版本 $target_id 完成内置 Skill 同步（current 未变更）"
    exit 0
  fi

  tmp_link="$releases_dir/.current.tmp.$$"
  ln -s "releases/$target_id" "$tmp_link"
  mv -Tf -- "$tmp_link" "$current_link"
  tmp_link=""
  mark_release_promoted "$target_id"
  log "promoted current -> releases/$target_id (previous=${current_id:-none})"
  if [[ $candidate_id == "$target_id" && -L $candidate_link ]]; then
    rm -f -- "$candidate_link"
    candidate_id=""
  fi
  prune_releases "$target_id" "$candidate_id"
  log "全员底座已切换至 $target_id；同事下次执行 novalab restart 或 novalab open 即可生效（如需回退可执行 --rollback --check）"
  exit 0
fi

[[ -z $source_dir || -z $archive_file ]] || die 'specify either --source or --archive, not both'
if [[ -n $releases_dir ]]; then
  [[ $prefix_set == false ]] || die 'cannot combine --prefix with --releases-dir'
  [[ $keep_count =~ ^[1-9][0-9]*$ ]] || die "--keep must be a positive integer: $keep_count"
  [[ ! -L $(realpath -ms -- "$releases_dir") ]] || die "releases-dir must not be a symlink: $releases_dir"
fi


if [[ -n $archive_file ]]; then
  archive_file=$(realpath -e -- "$archive_file") || die "archive does not exist: $archive_file"
  verify_archive_sidecar "$archive_file"
  extract_parent="/tmp"
  if [[ -n $releases_dir ]]; then
    mkdir -p -- "$releases_dir"
    extract_parent=$(realpath -e -- "$releases_dir")
  fi
  extract_stage=$(mktemp -d -- "$extract_parent/.deploy-unpack.XXXXXX")
  log "extracting archive $(basename -- "$archive_file")"
  tar -xzf "$archive_file" --no-same-owner -C "$extract_stage"
  if has_marker "$extract_stage"; then
    source_dir=$extract_stage
  else
    mapfile -t top_entries < <(find "$extract_stage" -mindepth 1 -maxdepth 1 -type d ! -type l)
    if (( ${#top_entries[@]} == 1 )) && has_marker "${top_entries[0]}"; then
      source_dir=${top_entries[0]}
    else
      die "archive does not contain a valid NovaLab base tree: $archive_file"
    fi
  fi
else
  [[ -n $source_dir ]] || source_dir="$repo/.runtime/base-dist"
  source_dir=$(realpath -e -- "$source_dir") || die "source directory does not exist: $source_dir"
fi

if [[ -n $releases_dir ]]; then
  mkdir -p -- "$releases_dir"
  releases_dir=$(realpath -e -- "$releases_dir")
  releases_root="$releases_dir/releases"
  [[ ! -L $releases_root ]] || die "releases directory must not be a symlink: $releases_root"
  mkdir -p -- "$releases_root"
  if [[ -z $release_id ]]; then
    if [[ -n $archive_file ]]; then
      base_name=$(basename -- "$archive_file")
      case $base_name in
        *.tar.gz) base_name=${base_name%.tar.gz} ;;
        *.tgz) base_name=${base_name%.tgz} ;;
      esac
      case $base_name in
        novalab-base-*) release_id=${base_name#novalab-base-} ;;
        novosense-analog-agent-base-*) release_id=${base_name#novosense-analog-agent-base-} ;;
        *) release_id=$base_name ;;
      esac
    else
      built_at=$(awk -F= '$1 == "built_at" { print $2; exit }' "$source_dir/manifest/BASE_MARKER" | tr -cd 'A-Za-z0-9._-')
      release_id="v${built_at:-$(date -u +%Y%m%d-%H%M%S)}"
    fi
  fi
  valid_release_id "$release_id" || die "invalid release-id: $release_id"
  prefix="$releases_root/$release_id"
fi

[[ ! -L $(realpath -ms -- "$prefix") ]] || die "prefix is a symbolic link: $prefix"
prefix=$(realpath -m -- "$prefix")
if [[ -n $releases_dir ]]; then
  [[ $prefix == "$releases_root/$release_id" ]] || die "release target escaped releases dir: $prefix"
fi
if [[ -f "$repo/AGENTS.md" && -d "$repo/scripts" ]]; then
  [[ $prefix != / && $prefix != "$repo" && $repo != "$prefix/"* &&
     $prefix != "$repo/upstream" && $prefix != "$repo/upstream/"* ]] || die "unsafe prefix: $prefix"
else
  [[ $prefix != / ]] || die "unsafe prefix: $prefix"
fi
[[ $prefix != "$source_dir" && $prefix != "$source_dir/"* && $source_dir != "$prefix/"* ]] ||
  die 'source and prefix must be separate directories'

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

has_marker "$source_dir" || die "source is missing a valid manifest/BASE_MARKER: $source_dir"
verify_links "$source_dir"
verify_plugin_sums "$source_dir"
validate_prefix

parent=$(dirname -- "$prefix")
mkdir -p -- "$parent"
parent=$(realpath -e -- "$parent")
prefix="$parent/$(basename -- "$prefix")"

lock_dir="$parent"
if [[ -n $releases_dir ]]; then lock_dir="$releases_dir"; fi
lock_node="$source_dir/runtime/node/bin/node"
acquire_local_lock "$lock_dir"
validate_prefix
active_current_id=""
active_candidate_id=""
if [[ -n $releases_dir ]]; then
  if [[ -L $releases_dir/current ]]; then
    active_current_id=$(read_release_link "$releases_dir/current") || die "invalid current symlink: $releases_dir/current"
  elif [[ -e $releases_dir/current ]]; then
    die "current is not a symlink: $releases_dir/current"
  fi
  if [[ -L $releases_dir/candidate ]]; then
    active_candidate_id=$(read_release_link "$releases_dir/candidate" format-only) || die "invalid candidate symlink: $releases_dir/candidate"
    if [[ ! -e $releases_root/$active_candidate_id && ! -L $releases_root/$active_candidate_id ]]; then
      log "WARNING: clearing dangling candidate symlink pointing to missing release: $active_candidate_id"
      rm -f -- "$releases_dir/candidate"
      active_candidate_id=""
    elif [[ ! -d $releases_root/$active_candidate_id || -L $releases_root/$active_candidate_id ]] || ! has_marker "$releases_root/$active_candidate_id"; then
      die "invalid candidate target directory: $releases_root/$active_candidate_id"
    fi
  elif [[ -e $releases_dir/candidate ]]; then
    die "candidate is not a symlink: $releases_dir/candidate"
  fi
  if [[ $stage_mode == true && -n $active_current_id && $active_current_id == "$release_id" ]]; then
    die "cannot stage over the active current release: $release_id"
  fi
fi

prepare_shared() {
  local current_user path parent_dir mode template old_id old_base site migrate=no home_canon
  current_user=$(id -un)
  shared_dir=${shared_dir:-$(dirname -- "$releases_dir")/dsh-shared}
  if [[ $stage_mode == true && ( -d $shared_dir/shared-skills || -L $releases_dir/current ) ]]; then
    # Existing live site during --stage: strictly read-only verification of shared root & site.env;
    # never mutate permissions, ACLs, or shared directories before --promote.
    validate_shared_site_readonly "$shared_dir"
    prepare_simulation
    if [[ -n $admin_group ]]; then
      for path in "$releases_dir" "$releases_root"; do
        admin_owned "$path" && [[ $(stat -c %a -- "$path") == 2775 ]] ||
          die "unsafe release root for group-managed stage (expected 2775): $path"
      done
    fi
    site="$shared_dir/site.env"
    owned_directory "$copy/config" 0755
    safe_file "$copy/config/site.env"
    install -m 0644 -- "$site" "$copy/config/site.env"
    safe_file "$copy/manifest/SHA256SUMS"
    chmod u+w -- "$copy/manifest/SHA256SUMS"
    (cd -- "$copy" && {
      sed -E '/^[[:xdigit:]]{64} [ *](\.\/)?config\/site\.env$/d' manifest/SHA256SUMS
      sha256sum -- ./config/site.env
    } > "$stage/site-sums")
    cat "$stage/site-sums" > "$copy/manifest/SHA256SUMS"
    return 0
  fi
  [[ $shared_dir != *[$'\r\n']* ]] || die 'invalid shared-dir'
  shared_dir=$(canonicalize_safe_shared_dir "$shared_dir") ||
    die "unsafe shared-dir (symlink or overlapping paths): $shared_dir"
  home_canon=""
  [[ -z ${HOME:-} ]] || home_canon=$(realpath -m -- "$HOME")
  [[ $shared_dir != / && $shared_dir != "${HOME:-}" && ( -z $home_canon || $shared_dir != "$home_canon" ) &&
     $shared_dir != "$repo" &&
     $shared_dir != "$releases_dir" && $shared_dir != "$releases_dir/"* && $releases_dir != "$shared_dir/"* &&
     $shared_dir != "$source_dir" && $shared_dir != "$source_dir/"* && $source_dir != "$shared_dir/"* ]] ||
    die "unsafe shared-dir (symlink or overlapping paths): $shared_dir"

  # Serialize publishers sharing a site across different --releases-dir roots, too.
  acquire_local_lock "$shared_dir"
  parent_dir=$(dirname -- "$shared_dir")
  while [[ ! -e $parent_dir ]]; do parent_dir=$(dirname -- "$parent_dir"); done
  for path in "$shared_dir/shared-skills" "$shared_dir/skills-submissions" "$shared_dir/telemetry" "$shared_dir/simulation" "$shared_dir/feedback" "$shared_dir/feedback/inbox" "$shared_dir/feedback/triage"; do
    [[ ! -L $path ]] || die "refusing symlink: $path"
  done
  site="$shared_dir/site.env"
  # Read only plain data first. Neither create nor change a foreign inode until
  # the names, process groups, owner UIDs, GID and parent have all been checked.
  [[ ! -L $shared_dir && ! -L $site && ( ! -e $site || ( -f $site && $(stat -c %h -- "$site") == 1 ) ) ]] ||
    die "refusing symlink, hard link or unsafe file: $site"
  if [[ -f $site ]]; then
    mode=$(stat -c %a -- "$site")
    (( (8#$mode & 002) == 0 )) || die "unsafe world-writable site.env: $site"
    parse_site "$site"
    configure_admin_group
  fi
  mode=$(stat -c %a -- "$parent_dir")
  [[ -d $parent_dir ]] && {
    [[ ( -O $parent_dir || $(stat -c %u -- "$parent_dir") == 0 ) && ( $((8#$mode & 022)) == 0 || -k $parent_dir ) ]] ||
    admin_owned "$parent_dir"
  } || die "unsafe shared-dir parent: $parent_dir"
  mkdir -p -- "$(dirname -- "$shared_dir")"
  safe_file "$site"
  if [[ -z $admin_group ]]; then owned_directory "$shared_dir" 0755
  else owned_directory "$shared_dir" 2775
  fi
  owned_directory "$copy/config" 0755
  safe_file "$copy/config/site.env"
  if [[ ! -e $site ]]; then
    template="$copy/config/site.env.example"
    safe_file "$template"
    # Only follow the managed current -> releases/<id> link. Never trust a foreign tree.
    if [[ -L $releases_dir/current ]]; then
      old_id=$(readlink -- "$releases_dir/current")
      old_base="$releases_root/${old_id#releases/}"
      [[ $old_id == releases/* ]] && valid_release_id "${old_id#releases/}" && has_marker "$old_base" ||
        die 'invalid current release for site.env migration'
      [[ ! -L $old_base/config ]] || die 'refusing symlink in old config'
      safe_file "$old_base/config/site.env"
      if [[ -f $old_base/config/site.env ]]; then
        template="$old_base/config/site.env"
        migrate=yes
        log "migrating site.env from $old_base"
      fi
    fi
    # Legacy minimal bases may have no example. Still supply all four site defaults.
    [[ -f $template ]] || template=/dev/null
    new_site=$(mktemp -- "$shared_dir/.site.env.XXXXXX")
    awk -v root="$shared_dir" -v publisher="$current_user" -v migrate="$migrate" '
      BEGIN {
        defaults["NOVOSENSE_ADMIN_USERS"] = publisher
        defaults["NOVOSENSE_SHARED_DIR"] = root
        defaults["NOVOSENSE_SHARED_SKILLS_DIR"] = root "/shared-skills"
        defaults["NOVOSENSE_SKILL_SUBMISSIONS_DIR"] = root "/skills-submissions"
        defaults["NOVOSENSE_TELEMETRY_DIR"] = root "/telemetry"
        defaults["NOVOSENSE_FEEDBACK_DIR"] = root "/feedback"
        n = split("NOVOSENSE_CANVAS_PORT_BASE NOVOSENSE_CANVAS_PORT_SPAN NOVOSENSE_BRIDGE_DYNAMIC_PORT_BASE NOVOSENSE_BRIDGE_DYNAMIC_PORT_SPAN NOVOSENSE_MANAGED_VIRTUOSO_MAX NOVOSENSE_MANAGED_VIRTUOSO_IDLE_TTL_SEC NOVOSENSE_MANAGED_VIRTUOSO_MEM_MAX_MB NOVOSENSE_DEFAULT_LOCALE NOVOSENSE_ALLOW_NATIVE_PICKER NOVOSENSE_FASTHUB_URL NOVOSENSE_ADMIN_USERS NOVOSENSE_ADMIN_GROUP NOVOSENSE_SHARED_DIR NOVOSENSE_CADENCE_INDEX_DIR NOVOSENSE_TELEMETRY_DIR NOVOSENSE_SHARED_SKILLS_DIR NOVOSENSE_SKILL_SUBMISSIONS_DIR NOVOSENSE_FEEDBACK_DIR NOVOSENSE_PROJECT_SKILLS_DIR NOVOSENSE_NFS_POLLING NOVOSENSE_CHOKIDAR_INTERVAL NOVOSENSE_PORT_BASE NOVOSENSE_PORT_SPAN NOVOSENSE_BRIDGE_PORT_BASE NOVOSENSE_BRIDGE_PORT_SPAN NOVOSENSE_SIM_SCRATCH NOVOSENSE_EDA_PROFILES NOVOSENSE_EDA_PROFILE NOVOSENSE_EDA_ENV_SCRIPT NOVOSENSE_OCEAN_IDLE_TTL_SEC NOVOSENSE_SPECTRE_MAX_CONCURRENCY NOVOSENSE_SPECTRE_MAX_TIMEOUT_SEC NOVOSENSE_PORT NOVOSENSE_CANVAS_PORT NOVOSENSE_BRIDGE_PORT NOVOSENSE_DSH_PORT NOVOSENSE_DEFAULT_WORKSPACE NOVOSENSE_SITE_MODELS_PATCH NOVOSENSE_IME_DIR NOVOSENSE_FIREFOX_BIN", allowed_list, " ")
        for (i = 1; i <= n; i++) allowed[allowed_list[i]] = 1
      }
      {
        sub(/\r$/, "")
        if ($0 ~ /^[[:space:]]*$/) {
          if (migrate != "yes") print
          next
        }
        if ($0 ~ /^[[:space:]]*#/) {
          if (migrate != "yes") print
          next
        }
        line = $0
        sub(/^[[:space:]]*(export[[:space:]]+)?/, "", line)
        if (line ~ /^[A-Z_][A-Z0-9_]*[[:space:]]*=/) {
          key = line
          sub(/[[:space:]]*=.*/, "", key)
          if (migrate == "yes" && !(key in allowed)) {
            print "deploy-base: skipping non-whitelisted site.env key during migration: " key > "/dev/stderr"
            next
          }
          if (migrate == "yes") {
            eq = index(line, "=")
            val = substr(line, eq + 1)
            sub(/^[[:space:]]+/, "", val)
            sub(/[[:space:]]+$/, "", val)
            if (substr(val, 1, 1) == "\"" || substr(val, 1, 1) == "\047") {
              quote = substr(val, 1, 1)
              rest = substr(val, 2)
              q = index(rest, quote)
              if (q == 0) {
                print "deploy-base: refusing malformed unclosed quote in site.env migration for key: " key > "/dev/stderr"
                exit 2
              }
              inner = substr(rest, 1, q - 1)
              tail = substr(rest, q + 1)
              if (tail !~ /^([[:space:]]+#.*)?$/ || inner ~ /[[:space:]]#/) {
                print "deploy-base: refusing ambiguous or malformed quoted value in site.env migration for key: " key > "/dev/stderr"
                exit 2
              }
              val = quote inner quote
            } else {
              sub(/(^|[[:space:]]+)#.*$/, "", val)
              sub(/[[:space:]]+$/, "", val)
            }
            if (key in defaults) {
              if (val == "" || val == "\"\"" || val == "\047\047") next
              present[key] = 1
            }
            print key "=" val
          } else {
            if (key in defaults) next
            print
          }
        }
      }
      END { for (key in defaults) if (!present[key]) print key "=\"" defaults[key] "\"" }
    ' "$template" > "$new_site"
    chmod 0644 -- "$new_site"
    mv -T -- "$new_site" "$site"
    new_site=""
    log "请核对 $site 中的 NOVOSENSE_FASTHUB_URL（公司内网速石地址）。修改后重新执行部署命令生效。"
  fi
  if [[ -z $admin_group ]]; then
    parse_site "$site"
    configure_admin_group
  fi
  if [[ -n $admin_group ]]; then
    for path in "$releases_dir" "$releases_root" "$shared_dir" "$shared_dir/shared-skills" "$shared_dir/feedback" "$shared_dir/feedback/triage"; do
      owned_directory "$path" 2775
    done
    shared_mode "$site" 664
    if [[ -e $shared_dir/site-models.patch.yml || -L $shared_dir/site-models.patch.yml ]]; then
      safe_file "$shared_dir/site-models.patch.yml"
      shared_mode "$shared_dir/site-models.patch.yml" 664
    fi
  else
    for path in "$shared_dir/shared-skills" "$shared_dir/feedback" "$shared_dir/feedback/triage"; do
      owned_directory "$path" 0755
    done
    chmod 0644 -- "$site"
  fi

  verify_site_shared_alignment "$site" "$shared_dir"
  prepare_simulation

  for path in "$shared_dir/skills-submissions" "$shared_dir/telemetry" "$shared_dir/feedback/inbox"; do
    configure_dropbox_dir "$path"
  done

  install -m 0644 -- "$site" "$copy/config/site.env"
  # The upstream manifest was verified before customization. Pin this release's snapshot for rollback.
  safe_file "$copy/manifest/SHA256SUMS"
  chmod u+w -- "$copy/manifest/SHA256SUMS"
  (cd -- "$copy" && {
    sed -E '/^[[:xdigit:]]{64} [ *](\.\/)?config\/site\.env$/d' manifest/SHA256SUMS
    sha256sum -- ./config/site.env
  } > "$stage/site-sums")
  cat "$stage/site-sums" > "$copy/manifest/SHA256SUMS"
}

stage=$(mktemp -d -- "$parent/.novosense-base-deploy.XXXXXX")
copy="$stage/new"
previous="$stage/previous"

log "staging base for $prefix"
cp -a --no-preserve=ownership -- "$source_dir" "$copy"
has_marker "$copy" || die 'staged base is missing its marker'
verify_links "$copy"
verify_plugin_sums "$copy"
[[ -f $copy/manifest/SHA256SUMS && ! -L $copy/manifest/SHA256SUMS ]] ||
  die 'staged base is missing manifest/SHA256SUMS'
(cd -- "$copy" && sha256sum --check --strict --quiet manifest/SHA256SUMS)

if [[ -n $releases_dir && $use_shared == true ]]; then
  chmod u+w -- "$copy"
  prepare_shared
elif [[ -n $releases_dir ]]; then
  # Do not let --no-shared-dir downgrade an existing group-managed site.
  if [[ -L $releases_dir/current ]]; then
    active=$(readlink -- "$releases_dir/current")
    [[ $active == releases/* ]] && valid_release_id "${active#releases/}" || die 'invalid current link'
    active_site="$releases_dir/$active/config/site.env"
    if [[ -f $active_site ]]; then
      safe_file "$active_site"
      parse_site "$active_site"
      [[ -z ${site_vals[NOVOSENSE_ADMIN_GROUP]:-} ]] || die 'cannot disable sharing on a group-managed site'
    fi
  fi
  if [[ -f $copy/config/site.env ]]; then
    safe_file "$copy/config/site.env"
    parse_site "$copy/config/site.env"
    configure_admin_group
    if [[ -n $admin_group ]]; then
      owned_directory "$releases_dir" 2775
      owned_directory "$releases_root" 2775
    fi
  fi
fi
chmod -R a+rX -- "$copy"
if [[ $readonly_base == true ]]; then
  chmod -R a-w,ug-s,-t -- "$copy"
else
  chmod -R u+w -- "$copy"
fi
verify_permissions "$copy"
if [[ $check == true && ! -x $copy/scripts/check-env.sh ]]; then
  die '--check requires the bundled scripts/check-env.sh'
fi

validate_prefix
chmod u+w -- "$copy"
if [[ -d $prefix ]]; then
  previous_mode=$(stat -c %a -- "$prefix")
  chmod u+w -- "$prefix"
  mv -T -- "$prefix" "$previous"
fi
mv -T -- "$copy" "$prefix"
moved_new_in_place=true
if [[ $readonly_base == true ]]; then chmod a-w -- "$prefix"; fi
verify_permissions "$prefix"
timeout --kill-after=5s 30s "$prefix/runtime/node/bin/node" --version
if [[ $check == true ]]; then
  timeout --kill-after=5s 90s "$prefix/scripts/check-env.sh" --base "$prefix"
fi
if [[ -n $releases_dir && $use_shared == true && $stage_mode == false ]]; then sync_builtin_skills; fi

if [[ -n $releases_dir ]]; then
  current_link="$releases_dir/current"
  candidate_link="$releases_dir/candidate"
  if [[ $stage_mode == true ]]; then
    mark_release_staged "$release_id"
    tmp_link="$releases_dir/.candidate.tmp.$$"
    ln -s "releases/$release_id" "$tmp_link"
    mv -Tf -- "$tmp_link" "$candidate_link"
    tmp_link=""
    committed=true
    log "staged candidate: $candidate_link -> releases/$release_id (current unchanged: ${active_current_id:-none})"
    if [[ $use_shared == true ]]; then
      log "跳过共享内置 Skill 同步（将在 --promote 全员切换时同步，不影响旧版同事）"
    fi
    prune_releases "$active_current_id" "$release_id"
    log "灰度试跑命令（直接复用本人历史对话与速石绑定，不影响其他同事）："
    log "  $candidate_link/bin/novalab open"
    log "确认无误后一键全员切换命令："
    if [[ $use_shared == true ]]; then
      log "  bash $0 --releases-dir $releases_dir --shared-dir $shared_dir --promote --sync-builtin-skills auto --check"
    else
      log "  bash $0 --releases-dir $releases_dir --promote --no-shared-dir --check"
    fi
  else
    tmp_link="$releases_dir/.current.tmp.$$"
    ln -s "releases/$release_id" "$tmp_link"
    mv -Tf -- "$tmp_link" "$current_link"
    tmp_link=""
    committed=true
    mark_release_promoted "$release_id"
    log "updated symlink: $current_link -> releases/$release_id"
    if [[ $active_candidate_id == "$release_id" && -L $candidate_link ]]; then
      rm -f -- "$candidate_link"
      active_candidate_id=""
    fi
    prune_releases "$release_id" "$active_candidate_id"
  fi
else
  committed=true
fi

if [[ $readonly_base == true ]]; then
  log "read-only base ready at $prefix"
else
  log "writable base ready at $prefix"
fi
