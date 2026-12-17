#!/usr/bin/env bash
set -Eeuo pipefail
unset LD_LIBRARY_PATH LD_PRELOAD NODE_OPTIONS NODE_PATH
umask 022

repo=$(cd -- "$(dirname -- "$(realpath -e -- "$0")")/.." && pwd -P)
source_dir="$repo/.runtime/base-dist"
out_dir="$repo/.runtime/release"
release_id=""

die() { printf 'pack-base: %s\n' "$*" >&2; exit 1; }
log() { printf 'pack-base: %s\n' "$*" >&2; }

while (( $# )); do
  case "$1" in
    --source|--out|--release-id)
      [[ -n ${2:-} && $2 != --* ]] || die "$1 requires a value"
      case "$1" in
        --source) source_dir=$2 ;;
        --out) out_dir=$2 ;;
        --release-id) release_id=$2 ;;
      esac
      shift 2
      ;;
    -h|--help)
      printf '%s\n' \
        'Usage: pack-base.sh [--source DIR] [--out DIR] [--release-id ID]' \
        'Packs a verified offline base into a relocatable .tar.gz + .sha256 + standalone deploy-base.sh.'
      exit 0
      ;;
    *) die "unknown argument: $1" ;;
  esac
done

source_dir=$(realpath -e -- "$source_dir") || die "source base does not exist: $source_dir"
[[ -f "$source_dir/manifest/BASE_MARKER" ]] && grep -Fxq 'novosense-analog-agent-base' "$source_dir/manifest/BASE_MARKER" ||
  die "invalid base marker in $source_dir"
[[ -f "$source_dir/manifest/SHA256SUMS" ]] || die "missing manifest/SHA256SUMS in $source_dir"
[[ -f "$source_dir/runtime/node/lib/libatomic.so.1" ]] || die "missing bundled runtime/node/lib/libatomic.so.1"
[[ -f "$source_dir/runtime/rsvg/lib64/librsvg-2.so.2" ]] || die "missing bundled runtime/rsvg/lib64/librsvg-2.so.2"
[[ -f "$source_dir/runtime/rsvg/lib64/libcroco-0.6.so.3" ]] || die "missing bundled runtime/rsvg/lib64/libcroco-0.6.so.3"

log "verifying source checksums before packing"
(cd -- "$source_dir" && sha256sum --check --strict --quiet manifest/SHA256SUMS)
(cd -- "$source_dir/plugins-offline" && sha256sum --check --strict --quiet SHA256SUMS)

if [[ -z $release_id ]]; then
  short_sha=$(git -C "$repo" rev-parse --short HEAD 2>/dev/null || printf 'nogit')
  release_id="v$(date -u +%Y%m%d-%H%M%S)-${short_sha}"
fi
LC_ALL=C bash -c '[[ $1 =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]]' _ "$release_id" || die "invalid release-id: $release_id"

mkdir -p -- "$out_dir"
out_dir=$(realpath -e -- "$out_dir")
archive_name="novalab-base-${release_id}.tar.gz"
archive_path="$out_dir/$archive_name"
stage=$(mktemp -d -- "$out_dir/.pack-stage.XXXXXX")
trap 'rm -rf -- "$stage"' EXIT

log "packing $archive_name from $source_dir"
tar -C "$source_dir" \
  --transform "flags=rh;s,^\.,novalab-base-${release_id}," \
  -czf "$stage/$archive_name" .

(cd -- "$stage" && sha256sum -- "$archive_name" > "$archive_name.sha256")
mv -fT -- "$stage/$archive_name" "$archive_path"
mv -fT -- "$stage/$archive_name.sha256" "$archive_path.sha256"
install -m 755 -- "$repo/scripts/deploy-base.sh" "$out_dir/deploy-base.sh"

cat > "$out_dir/RELEASE-README.txt" <<README
NovaLab 离线交付包（${release_id}）

将以下 3 个文件复制到公司服务器发布目录（例如 /nashome/ns503/incoming/）：
  1. ${archive_name}
  2. ${archive_name}.sha256
  3. deploy-base.sh

部署（零 sudo，自动校验 SHA256、锁只读、原子更新 current 软链、保留最近 5 个历史版本）：
  ./deploy-base.sh \\
    --archive ./${archive_name} \\
    --releases-dir /nashome/ns503/novalab \\
    --release-id ${release_id} \\
    --keep 5 --readonly --check

同事启动个人工作台：
  /nashome/ns503/novalab/current/bin/novalab open

回滚到上一版本：
  ./deploy-base.sh --releases-dir /nashome/ns503/novalab --rollback --check
README

log "release bundle ready in $out_dir ($(du -sh "$archive_path" | awk '{print $1}'))"
