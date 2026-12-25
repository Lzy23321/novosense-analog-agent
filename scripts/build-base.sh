#!/usr/bin/env bash
set -Eeuo pipefail
unset LD_LIBRARY_PATH LD_PRELOAD NODE_OPTIONS NODE_PATH
umask 022

repo=$(cd -- "$(dirname -- "$(realpath -e -- "$0")")/.." && pwd -P)
output="$repo/.runtime/base-dist"
cache="$repo/.runtime/cache"
source "$repo/scripts/version-lock.sh"
lock="$repo/config/versions.lock.yaml"
node_version=$(locked_value "$lock" node)
dsh_version=$(locked_value "$lock" dsh)
pnpm_version=$(locked_value "$lock" pnpm)
canvas_version=$(locked_value "$lock" analogCanvas)
canvas_commit=$(locked_value "$lock" analogCanvasCommit)
genui_commit=$(locked_value "$lock" dshGenuiCommit)
genui_patch=$(locked_value "$lock" dshGenuiPatchDir)
genui_sha256=$(locked_value "$lock" dshGenuiOfflineSha256)
locked_plugin_version() {
  local version
  version=$(locked_value "$lock" "$1" plugins) || return 1
  [[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+([-+.][0-9A-Za-z.-]+)?$ ]] || { echo "Invalid locked version for $1" >&2; return 1; }
  printf '%s' "$version"
}
firefox_version=$(locked_value "$lock" firefox)
firefox_lang=$(locked_value "$lock" firefoxLang)
offline=false
build_ime=true
build_firefox=true
build_python=true

die() { printf 'build-base: %s\n' "$*" >&2; exit 1; }
log() { printf 'build-base: %s\n' "$*" >&2; }

while (( $# )); do
  case "$1" in
    --output|--cache|--node-version|--dsh-version|--firefox-version|--firefox-lang)
      [[ -n ${2:-} && $2 != --* ]] || die "$1 requires a value"
      case "$1" in
        --output) output=$2 ;;
        --cache) cache=$2 ;;
        --node-version) node_version=${2#v} ;;
        --dsh-version) dsh_version=$2 ;;
        --firefox-version) firefox_version=$2 ;;
        --firefox-lang) firefox_lang=$2 ;;
      esac
      shift 2
      ;;
    --offline) offline=true; shift ;;
    --skip-ime) build_ime=false; shift ;;
    --skip-firefox) build_firefox=false; shift ;;
    --skip-python) build_python=false; shift ;;
    -h|--help)
      printf '%s\n' 'Usage: build-base.sh [--output DIR] [--cache DIR] [--offline]' \
        '                     [--node-version VER] [--dsh-version VER] [--skip-ime]' \
        '                     [--firefox-version VER] [--firefox-lang LANG] [--skip-firefox]' \
        "Firefox defaults to $firefox_version ($firefox_lang)." \
        'Offline builds require the Node archive, populated npm and pnpm caches,' \
        'and the Firefox archive and SHA-256 checksum unless --skip-firefox is set.'
      exit 0
      ;;
    *) die "unknown argument: $1" ;;
  esac
done

[[ $node_version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "invalid Node version: $node_version"
[[ $pnpm_version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "invalid pnpm version: $pnpm_version"
[[ $canvas_version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && $canvas_commit =~ ^[0-9a-f]{40}$ ]] || die 'invalid Analog Canvas lock'
[[ $genui_commit =~ ^[0-9a-f]{40}$ && $genui_sha256 =~ ^[0-9a-f]{64}$ ]] || die 'invalid GenUI lock'
[[ $dsh_version =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z]+([.-][0-9A-Za-z]+)*)?$ ]] ||
  die "invalid DSH version: $dsh_version"
[[ $firefox_version =~ ^[0-9]+(\.[0-9]+)+([a-z][a-z0-9]*)?$ ]] ||
  die "invalid Firefox version: $firefox_version"
[[ $firefox_lang =~ ^[A-Za-z]+(-[A-Za-z0-9]+)*$ ]] || die "invalid Firefox language: $firefox_lang"
[[ $(uname -m) == x86_64 ]] || die 'the bundled Node archive requires x86_64'

# Protect the checkout and its upstream sources even if an argument uses an alias.
[[ ! -L $(realpath -ms -- "$output") ]] || die "output is a symbolic link: $output"
output=$(realpath -m -- "$output")
cache=$(realpath -m -- "$cache")
for dir in "$output" "$cache"; do
  [[ $dir != / && $dir != "$repo" && $repo != "$dir/"* ]] || die "unsafe directory: $dir"
  [[ $dir != "$repo/upstream" && $dir != "$repo/upstream/"* ]] || die "unsafe directory: $dir"
done
[[ $output != "$cache" && $output != "$cache/"* && $cache != "$output/"* ]] ||
  die 'output and cache must be separate directories'

managed_output() {
  local marker="$output/manifest/BASE_MARKER" entry
  [[ ! -L $output ]] || die "output is a symbolic link: $output"
  if [[ -e $output ]]; then
    [[ -d $output ]] || die "output is not a directory: $output"
    entry=$(find "$output" -mindepth 1 -maxdepth 1 -print -quit) ||
      die "cannot inspect output directory: $output"
    if [[ -n $entry ]]; then
      [[ -f $marker && ! -L $marker && ! -L $output/manifest ]] &&
        grep -Fxq 'novosense-analog-agent-base' "$marker" ||
        die "output is not a managed base: $output"
    fi
  fi
}

managed_output
mkdir -p -- "$(dirname -- "$output")" "$cache"
stage=$(mktemp -d -- "$(dirname -- "$output")/.novosense-base-build.XXXXXX")
work=
download=
previous_mode=
cleanup() {
  local status=$?
  if [[ -d $stage/previous && ! -e $output && ! -L $output ]]; then
    if ! mv -T -- "$stage/previous" "$output"; then
      log "could not restore previous base at $stage/previous"
      return 1
    fi
  fi
  if [[ -n $previous_mode && -d $output && -d $stage/base ]]; then
    chmod "$previous_mode" -- "$output" || status=1
  fi
  if [[ -d $stage/previous ]]; then chmod -R u+w -- "$stage/previous" || status=1; fi
  rm -rf -- "$stage" ${work:+"$work"} ${download:+"$download"} || status=1
  return "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'log "failed at line $LINENO (exit $?)"' ERR

work=$(mktemp -d /tmp/novosense-base-build.XXXXXX)
dist="$stage/base"
offline_dir="$dist/plugins-offline"
tarballs="$offline_dir/tarballs"
mkdir -p -- "$dist"/{bin,config,dsh,manifest,scripts} "$dist/runtime"/{node,pnpm/bin} "$tarballs"

ime_status=disabled
ime_path=runtime/ime
if [[ $build_ime == true ]]; then
  "$repo/scripts/build-ime-runtime.sh" --output "$dist"
  ime_status=enabled
fi

python_status=disabled
python_path=runtime/python
if [[ $build_python == true ]]; then
  py_args=(--output "$dist" --cache "$cache")
  [[ $offline != true ]] || py_args+=(--offline)
  "$repo/scripts/build-python-runtime.sh" "${py_args[@]}"
  python_status=enabled
  if [[ -x "$repo/scripts/build-cadence-index.sh" ]]; then
    index_args=(--output "$dist" --cache "$cache" --python "$dist/runtime/python/bin/python3")
    "$repo/scripts/build-cadence-index.sh" "${index_args[@]}"
    "$repo/scripts/build-cadence-index.sh" "${index_args[@]}" --spectre
  fi
fi

check_tree() {
  local root=$1 forbidden link target resolved
  forbidden=$(find "$root" \( -name .git -o -name upstream -o -name .ssh \
    -o -name .credentials.yaml -o -name .credentials.yml -o -name '*.key' \
    -o -name '*.p12' -o -name '*.pfx' -o -name id_rsa -o -name id_ed25519 -o -name id_ecdsa \
    -o \( ! -type f ! -type d ! -type l \) \) -print -quit)
  [[ -z $forbidden ]] || die "file is not allowed in the base: $forbidden"
  while IFS= read -r -d '' link; do
    target=$(readlink -- "$link")
    [[ $target != /* ]] && resolved=$(realpath -e -- "$link") && [[ $resolved == "$root/"* ]] ||
      die "link is not relocatable: $link -> $target"
  done < <(find "$root" -type l -print0)
}

firefox_sha256() {
  LC_ALL=C awk -v path="$1" '
    NF == 2 && $2 == path && length($1) == 64 && $1 ~ /^[[:xdigit:]]+$/ { hash = $1; matches++ }
    END { if (matches != 1) exit 1; print hash }
  ' "$2"
}

curl_flags=(--fail --silent --show-error --location --connect-timeout 15 --max-time 180 --retry 2)
firefox_path=runtime/firefox
if [[ $build_firefox == true ]]; then
  firefox_archive_name="firefox-$firefox_version.tar.xz"
  firefox_archive="$cache/$firefox_archive_name"
  firefox_checksum_file="$firefox_archive.sha256"
  firefox_release_path="linux-x86_64/$firefox_lang/$firefox_archive_name"

  # The cache filename is shared by all locales for a release.
  exec {firefox_cache_lock}<"$cache"
  flock -x -w 600 "$firefox_cache_lock" || die "timed out waiting for the Firefox cache: $cache"
  firefox_source_dir=$cache
  firefox_checksum=
  if [[ -f $firefox_archive && -f $firefox_checksum_file ]]; then
    checksum_header=$(head -n 1 -- "$firefox_checksum_file") ||
      die "invalid Firefox checksum file: $firefox_checksum_file"
    # The existing untagged cache was seeded with the default locale.
    cached_lang=zh-CN
    if [[ $checksum_header == '# locale: '* ]]; then
      cached_lang=${checksum_header#'# locale: '}
    fi
    if [[ $cached_lang == "$firefox_lang" ]]; then
      firefox_checksum=$(firefox_sha256 "$firefox_archive_name" "$firefox_checksum_file") ||
        die "invalid Firefox checksum file: $firefox_checksum_file"
    fi
  fi

  if [[ -z $firefox_checksum ]]; then
    [[ $offline == false ]] ||
      die "Firefox $firefox_version ($firefox_lang) requires a matching archive and checksum in $cache"
    log "downloading Firefox $firefox_version ($firefox_lang)"
    download=$(mktemp -d -- "$cache/.firefox-download.XXXXXX")
    firefox_source_dir=$download
    curl -q "${curl_flags[@]}" \
      "https://archive.mozilla.org/pub/firefox/releases/$firefox_version/SHA256SUMS" -o "$download/SHA256SUMS"
    firefox_checksum=$(firefox_sha256 "$firefox_release_path" "$download/SHA256SUMS") ||
      die "missing or invalid Mozilla checksum for $firefox_release_path"
    curl -q "${curl_flags[@]}" \
      "https://download-installer.cdn.mozilla.net/pub/firefox/releases/$firefox_version/$firefox_release_path" \
      -o "$download/$firefox_archive_name"
  fi

  (cd -- "$firefox_source_dir" &&
    printf '%s  %s\n' "$firefox_checksum" "$firefox_archive_name" | sha256sum --check --strict -)
  if [[ -n $download ]]; then
    printf '# locale: %s\n%s  %s\n' "$firefox_lang" "$firefox_checksum" "$firefox_archive_name" \
      > "$download/$firefox_archive_name.sha256"
    rm -f -- "$firefox_checksum_file"
    mv -fT -- "$download/$firefox_archive_name" "$firefox_archive"
    mv -fT -- "$download/$firefox_archive_name.sha256" "$firefox_checksum_file"
    rm -r -- "$download"
    download=
  fi

  firefox_dir="$dist/$firefox_path"
  mkdir -p -- "$firefox_dir"
  tar -xJf "$firefox_archive" --strip-components=1 --no-same-owner -C "$firefox_dir"
  exec {firefox_cache_lock}<&-
  check_tree "$firefox_dir"
  [[ -f $firefox_dir/firefox && -x $firefox_dir/firefox ]] || die 'Firefox executable missing from archive'
  mkdir -p -- "$firefox_dir/distribution"
  cat > "$firefox_dir/distribution/policies.json" <<'POLICIES'
{
  "policies": {
    "DisableAppUpdate": true,
    "DisableTelemetry": true,
    "DisablePocket": true,
    "DisableFirefoxStudies": true,
    "DontCheckDefaultBrowser": true,
    "OverrideFirstRunPage": "",
    "OverridePostUpdatePage": "",
    "Preferences": {
      "network.manage-offline-status": {
        "Value": false,
        "Status": "default"
      }
    }
  }
}
POLICIES
  actual_firefox=$(timeout 30s "$firefox_dir/firefox" --version) || die 'Firefox --version failed'
  [[ $actual_firefox == "Mozilla Firefox $firefox_version" ]] || die "unexpected Firefox version: $actual_firefox"
fi

archive_name="node-v$node_version-linux-x64.tar.xz"
archive="$cache/$archive_name"
node_url="https://nodejs.org/dist/v$node_version"
if [[ ! -f $archive ]]; then
  [[ $offline == false ]] || die "Node archive missing from cache: $archive"
  log "downloading Node $node_version"
  download=$(mktemp -d -- "$cache/.node-download.XXXXXX")
  curl -q "${curl_flags[@]}" "$node_url/$archive_name" -o "$download/$archive_name"
  curl -q "${curl_flags[@]}" "$node_url/SHASUMS256.txt" -o "$download/SHASUMS256.txt"
  awk -v name="$archive_name" '$2 == name { print }' "$download/SHASUMS256.txt" > "$download/$archive_name.sha256"
  (cd -- "$download" && sha256sum --check --strict "$archive_name.sha256")
  mv -fT -- "$download/$archive_name.sha256" "$archive.sha256"
  mv -fT -- "$download/$archive_name" "$archive"
fi
if [[ -f $archive.sha256 ]]; then
  (cd -- "$cache" && sha256sum --check --strict "$archive_name.sha256")
fi
tar -xJf "$archive" --strip-components=1 --no-same-owner -C "$dist/runtime/node"

# Bundle Rocky 8 libatomic.so.1 so Node 26 runs on hosts without the libatomic RPM.
host_libatomic=$(realpath -e /usr/lib64/libatomic.so.1 2>/dev/null || true)
[[ -f $host_libatomic ]] || die 'missing host /usr/lib64/libatomic.so.1 required to make Node self-contained'
install -d -m 755 -- "$dist/runtime/node/lib"
install -m 755 -- "$host_libatomic" "$dist/runtime/node/lib/libatomic.so.1"
mv -- "$dist/runtime/node/bin/node" "$dist/runtime/node/bin/node.real"
cat > "$dist/runtime/node/bin/node" <<'NODE_WRAPPER'
#!/bin/bash
here=$(cd -- "$(dirname -- "$0")" && pwd -P)
lib_dir="$here/../lib"
unset LD_PRELOAD
if [[ -f "$lib_dir/libatomic.so.1" ]]; then
  export LD_LIBRARY_PATH="$lib_dir"
else
  unset LD_LIBRARY_PATH
fi
exec "$here/node.real" "$@"
NODE_WRAPPER
chmod 755 -- "$dist/runtime/node/bin/node"

# Bundle librsvg2 + libcroco so SVG screenshots run natively without host librsvg2 RPM.
host_librsvg=$(realpath -e /usr/lib64/librsvg-2.so.2 2>/dev/null || true)
host_libcroco=$(realpath -e /usr/lib64/libcroco-0.6.so.3 2>/dev/null || true)
if [[ -f $host_librsvg && -f $host_libcroco ]]; then
  install -d -m 755 -- "$dist/runtime/rsvg/lib64"
  install -m 755 -- "$host_librsvg" "$dist/runtime/rsvg/lib64/librsvg-2.so.2"
  install -m 755 -- "$host_libcroco" "$dist/runtime/rsvg/lib64/libcroco-0.6.so.3"
else
  log 'warning: host librsvg2/libcroco not found; skipping bundled SVG native renderer'
fi

# Bundle Noto Sans CJK SC Regular & Bold fonts so Web UI and screenshots render crisp Chinese on minimal hosts.
if [[ -f /usr/share/fonts/google-noto-cjk/NotoSansCJK-Regular.ttc ]]; then
  install -d -m 755 -- "$dist/runtime/fonts"
  install -m 644 -- /usr/share/fonts/google-noto-cjk/NotoSansCJK-Regular.ttc "$dist/runtime/fonts/NotoSansCJK-Regular.ttc"
  if [[ -f /usr/share/fonts/google-noto-cjk/NotoSansCJK-Bold.ttc ]]; then
    install -m 644 -- /usr/share/fonts/google-noto-cjk/NotoSansCJK-Bold.ttc "$dist/runtime/fonts/NotoSansCJK-Bold.ttc"
  fi
  printf 'novosense-fonts=NotoSansCJK
' > "$dist/runtime/fonts/FONTS_MARKER"
  chmod 644 -- "$dist/runtime/fonts/FONTS_MARKER"
else
  log 'warning: host NotoSansCJK font not found; skipping bundled CJK fonts'
fi

export PATH="$dist/runtime/node/bin:$dist/runtime/pnpm/bin:/usr/bin:/bin"
touch "$work/empty-user.npmrc" "$work/empty-global.npmrc"
export npm_config_cache="$cache/npm" npm_config_userconfig="$work/empty-user.npmrc" npm_config_globalconfig="$work/empty-global.npmrc"
export npm_config_registry=https://registry.npmjs.org/ npm_config_audit=false npm_config_fund=false
export npm_config_update_notifier=false npm_config_fetch_retries=2 npm_config_fetch_timeout=120000
export PNPM_CONFIG_STORE_DIR="$cache/pnpm/store"
export XDG_CACHE_HOME="$cache/xdg-cache" XDG_CONFIG_HOME="$work/xdg-config" XDG_DATA_HOME="$work/xdg-data"
export PNPM_CONFIG_REGISTRY=https://registry.npmjs.org/ PNPM_CONFIG_FETCH_RETRIES=2
export PNPM_CONFIG_FETCH_TIMEOUT=120000 PNPM_CONFIG_ENABLE_GLOBAL_VIRTUAL_STORE=false
offline_args=()
if [[ $offline == true ]]; then
  offline_args=(--offline)
  export PNPM_CONFIG_OFFLINE=true npm_config_offline=true PNPM_CONFIG_FETCH_RETRIES=0
  export HTTP_PROXY=http://127.0.0.1:1 HTTPS_PROXY=http://127.0.0.1:1 ALL_PROXY=http://127.0.0.1:1 NO_PROXY=
  export http_proxy=$HTTP_PROXY https_proxy=$HTTPS_PROXY all_proxy=$ALL_PROXY no_proxy=
fi
bounded() { timeout --kill-after=10s 15m "$@"; }

install_with_local_cache() {
  if [[ $offline == true && $cache == "$repo/.runtime/cache" && -d ${HOME:-}/.local/share/pnpm/store ]]; then
    log 'trying the local development pnpm cache for the offline build'
    if bounded env -u PNPM_CONFIG_STORE_DIR -u XDG_DATA_HOME -u XDG_CACHE_HOME "$@"; then return 0; fi
    log 'retrying with the base builder cache'
  fi
  bounded "$@"
}

actual_node=$(timeout 30s node --version)
[[ $actual_node == "v$node_version" ]] || die "unexpected Node version: $actual_node"
log "installing pnpm $pnpm_version and DSH $dsh_version"
printf '%s\n' '{"name":"novosense-pnpm-runtime","private":true}' > "$dist/runtime/pnpm/package.json"
printf '%s\n' '{"name":"novosense-dsh-runtime","private":true}' > "$dist/dsh/package.json"
(cd -- "$dist/runtime/pnpm" && bounded npm install --save-exact --omit=dev --ignore-scripts "${offline_args[@]}" "pnpm@$pnpm_version")
(cd -- "$dist/dsh" && bounded npm install --save-exact --omit=dev --ignore-scripts "${offline_args[@]}" "@deepseek-ai/dsh@$dsh_version")

branding="$repo/patches/dsh-branding/apply-dsh-branding.mjs"
node "$branding" "$dist/dsh/node_modules"
node "$branding" --check "$dist/dsh/node_modules"

nfs_watch_patch="$repo/patches/dsh-nfs-skill-watch/apply-nfs-skill-watch.mjs"
node "$nfs_watch_patch" "$dist/dsh/node_modules"
node "$nfs_watch_patch" --check "$dist/dsh/node_modules"

cat > "$dist/runtime/pnpm/bin/pnpm" <<'LAUNCHER'
#!/bin/bash
set -e
unset LD_LIBRARY_PATH LD_PRELOAD
here=$(cd -- "$(dirname -- "$0")" && pwd -P)
export PATH="$here/../../node/bin:$PATH"
exec "$here/../../node/bin/node" "$here/../node_modules/pnpm/bin/pnpm.mjs" "$@"
LAUNCHER

# npm's generated link uses /usr/bin/env node; make direct calls self-contained too.
dsh_bin="$dist/dsh/node_modules/.bin/dsh"
[[ -L $dsh_bin && -x $dsh_bin && $(readlink -- "$dsh_bin") == ../@deepseek-ai/dsh/lib/bin.js ]] ||
  die 'npm did not install the expected DSH entry point'
rm -- "$dsh_bin"
cat > "$dsh_bin" <<'LAUNCHER'
#!/bin/bash
set -e
unset LD_LIBRARY_PATH LD_PRELOAD
here=$(cd -- "$(dirname -- "$0")" && pwd -P)
base=$(cd -- "$here/../../.." && pwd -P)
export PATH="$base/runtime/node/bin:$base/runtime/pnpm/bin:$PATH"
exec "$base/runtime/node/bin/node" "$here/../@deepseek-ai/dsh/lib/bin.js" "$@"
LAUNCHER
chmod 755 -- "$dist/runtime/pnpm/bin/pnpm" "$dsh_bin"

actual_pnpm=$(timeout 30s "$dist/runtime/pnpm/bin/pnpm" --version)
[[ $actual_pnpm == "$pnpm_version" ]] || die "unexpected pnpm version: $actual_pnpm"
actual_dsh=$(timeout 30s "$dsh_bin" --version)
[[ $actual_dsh == "$dsh_version" || $actual_dsh == "dsh $dsh_version" ]] ||
  die "unexpected DSH version: $actual_dsh"

check_private_keys() {
  local status
  if grep -rIlE '^-----BEGIN ([A-Z0-9]+ )*PRIVATE KEY-----[[:space:]]*$' "$@"; then
    die 'private key found in files selected for packaging'
  else
    status=$?
    [[ $status == 1 ]] || die 'could not scan files selected for packaging'
  fi
}

lifecycle_scripts='preinstall install postinstall prepublish preprepare prepare postprepare prepack postpack prepublishOnly publish postpublish dependencies'
build_plugin() (
  local source=$1 name=$2 version=$3
  shift 3
  local dir="$work/$name" prod="$work/$name-prod" package archive dep
  log "building $name $version from a temporary copy"
  mkdir -p -- "$dir" "$prod"
  tar -C "$source" --exclude='./.git' --exclude='./node_modules' --exclude='./lib' -cf - . |
    tar -xf - -C "$dir"
  cd -- "$dir"

  if [[ $name != dshmarket ]]; then
    # Use the base's pnpm without fetching the CLI version named by upstream.
    node -e '
      const fs = require("node:fs");
      const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
      pkg.packageManager = "pnpm@" + process.argv[1];
      fs.writeFileSync("package.json", JSON.stringify(pkg, null, 2) + "\n");
    ' "$pnpm_version"
    if [[ $name == novosense-analog-canvas || $name == novosense-skill-hub || $name == novosense-svg-preview || $name == novosense-feedback ]]; then
      install_with_local_cache pnpm install --frozen-lockfile --ignore-scripts --fetch-retries=0 "${offline_args[@]}"
    else
      bounded pnpm install --frozen-lockfile --ignore-scripts "${offline_args[@]}"
    fi
    bounded pnpm run build
    local has_client
    has_client=$(node -e 'const p = JSON.parse(require("node:fs").readFileSync("package.json", "utf8")); process.stdout.write(p.dsh?.client ? "1" : "0");')
    if [[ $name == dsh-better-sidebar ]]; then
      [[ -f lib/index.js && -f lib/clues.js && -f lib/client.js ]] || die "$name build output missing"
      # Keep the upstream declaration build on its frozen SDK. At runtime
      # alpha.4 exposes these functions through two public package roots.
      echo 'dc13c9f66b878b0689a2b3ead7a9ab277226a1755b221c1fdd3db5c59a1909bd  src/sidechat-core.ts' | sha256sum -c -
      node --input-type=module <<'NODE'
import fs from 'node:fs'
const code = fs.readFileSync('lib/index.js', 'utf8')
const before = 'import { foldSurface, isSurfaceEligibleType } from "@deepseek-ai/dsh-session/surface";'
const after = 'import { foldSurface } from "@deepseek-ai/dsh-session-store";\nimport { isSurfaceEligibleType } from "@deepseek-ai/dsh-session";'
if (code.split(before).length !== 2) throw new Error('Review Better Sidebar session imports')
fs.writeFileSync('lib/index.js', code.replace(before, after))
NODE
    elif [[ $has_client == 1 ]]; then
      [[ -f lib/index.js && -f lib/client.js ]] || die "$name build output missing"
    else
      [[ -f lib/index.js ]] || die "$name build output missing"
    fi
  else
    node "$repo/patches/dsh-market/apply-offline.mjs" "$dir"
    bounded npm ci --ignore-scripts "${offline_args[@]}"
    bounded npm run build
    node "$repo/patches/dsh-branding/patch-dshmarket-branding.mjs" "$dir"
    [[ -f lib/index.js && -f client/client.js ]] || die "$name build output missing"
  fi

  # Copy only production modules selected from the locked build, dereferencing pnpm's links.
  for dep in "$@"; do
    [[ -f node_modules/$dep/package.json ]] || die "$name runtime dependency missing: $dep"
    cp -aL -- "node_modules/$dep" "$prod/$dep"
  done
  mv -- node_modules "$work/$name-dev"
  mv -- "$prod" node_modules

  node - "$name" "$version" "$lifecycle_scripts" "$dsh_version" <<'NODE'
const fs = require('node:fs');
const [name, version, lifecycle, dshVersion] = process.argv.slice(2);
const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
if (pkg.name !== name || pkg.version !== version) {
  throw new Error('Unexpected plugin version: ' + pkg.name + '@' + pkg.version);
}
for (const script of lifecycle.split(' ')) delete pkg.scripts?.[script];
const descriptions = {
  'dsh-better-sidebar': '右侧增强工作栏，集成文件树、代码预览、变更对比与侧栏扩展。',
  dshmarket: '纳芯智研离线插件市场，集中浏览与管理公司审核发布的离线插件。',
};
if (Object.hasOwn(descriptions, name)) {
  delete pkg.peerDependencies;
  delete pkg.peerDependenciesMeta;
  pkg.description = descriptions[name];
  const locale = JSON.parse(fs.readFileSync('locale/zh.json', 'utf8'));
  locale.meta.description = pkg.description;
  fs.writeFileSync('locale/zh.json', JSON.stringify(locale, null, 2) + '\n');
}
if (['novosense-analog-canvas', 'novosense-svg-preview'].includes(name)) {
  pkg.description = JSON.parse(fs.readFileSync('locale/zh.json', 'utf8')).meta.description;
}
if (name === 'dshmarket') {
  pkg.engines = { ...pkg.engines, dsh: '^' + dshVersion };
  const undici = JSON.parse(fs.readFileSync('node_modules/undici/package.json', 'utf8'));
  if (undici.version !== '7.30.2') throw new Error('Unexpected undici version: ' + undici.version);
  pkg.dependencies.undici = undici.version;
}
delete pkg.bundleDependencies;
const runtimeDeps = Object.keys(pkg.dependencies ?? {});
if (runtimeDeps.length > 0) pkg.bundledDependencies = runtimeDeps;
else delete pkg.bundledDependencies;
fs.writeFileSync('package.json', JSON.stringify(pkg, null, 2) + '\n');
NODE

  package="$name-$version.tgz"
  # pnpm applies the nested files whitelist when packing bundled dependencies.
  # yaml declares a CLI outside that list; include its executable as well.
  if [[ $name == dsh-better-sidebar ]]; then
    node -e 'const fs = require("node:fs"); const file = "node_modules/yaml/package.json";
      const pkg = JSON.parse(fs.readFileSync(file)); pkg.files.push(pkg.bin.replace(/^\.\//, ""));
      fs.writeFileSync(file, JSON.stringify(pkg, null, 2) + "\n");'
  fi
  rm -f -- pnpm-workspace.yaml pnpm-lock.yaml
  printf 'nodeLinker: hoisted\n' > pnpm-workspace.yaml
  bounded pnpm pack --pack-destination "$tarballs"
  archive="$work/$name-unpacked"
  mkdir -- "$archive"
  tar -xzf "$tarballs/$package" --no-same-owner -C "$archive"
  archive="$archive/package"
  check_tree "$archive"
  check_private_keys "$archive"
  [[ -z $(find "$archive" -type l -print -quit) ]] || die "$package contains a symbolic link"
  [[ -f $archive/lib/index.js && -f $archive/cordis.patch.yml ]] || die "$package is missing runtime files"
  if [[ $name == dsh-better-sidebar ]]; then
    [[ -f $archive/node_modules/yaml/bin.mjs && -f $archive/lib/clues.js && -f $archive/lib/client.js ]] || die "$package is missing sidebar assets"
  elif [[ $name != dshmarket ]]; then
    local pkg_has_client
    pkg_has_client=$(node -e 'const p = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")); process.stdout.write(p.dsh?.client ? "1" : "0");' "$archive/package.json")
    [[ -f $archive/icon.svg && -f $archive/locale/zh.json && -f $archive/locale/en.json ]] ||
      die "$package is missing plugin assets"
    if [[ $pkg_has_client == 1 ]]; then
      [[ -f $archive/lib/client.js ]] || die "$package is missing client bundle"
    fi
    if [[ $name == novosense-skill-hub ]]; then
      [[ -f $archive/skills-builtin/ns-skill-creator-lite/SKILL.md && -f $archive/skills-builtin/ns-skill-creator/SKILL.md && -f $archive/skills-builtin/ns-skill-creator/scripts/run_eval.py ]] || die "$package is missing builtin ns-skill-creator skills"
    fi
    if [[ $name == novosense-feedback ]]; then
      [[ -f $archive/skills-builtin/ns-bug-diagnose/SKILL.md ]] || die "$package is missing builtin ns-bug-diagnose skill"
    fi
    if [[ $name == novosense-sim ]]; then
      [[ -f $archive/templates/pdk-netlist.il && -f $archive/templates/novosense_cdf_engine.il ]] || die "$package is missing CDF/OCEAN templates"
      cmp -s "$archive/templates/novosense_cdf_engine.il" "$repo/patches/virtuoso-bridge/novosense_cdf_engine.il" || die "$package novosense_cdf_engine.il drifted from patches/virtuoso-bridge/novosense_cdf_engine.il"
    fi
  else
    [[ -f $archive/client/client.js ]] || die "$package is missing market client assets"
  fi
  for dep in "$@"; do
    [[ -f $archive/node_modules/$dep/package.json ]] || die "$package did not bundle $dep"
  done
  node - "$archive/package.json" "$lifecycle_scripts" <<'NODE'
const fs = require('node:fs');
const [path, lifecycle] = process.argv.slice(2);
const pkg = JSON.parse(fs.readFileSync(path, 'utf8'));
for (const script of lifecycle.split(' ')) {
  if (Object.hasOwn(pkg.scripts ?? {}, script)) throw new Error('Install hook in archive: ' + script);
}
NODE
)

canvas_checksums() (
  cd -- "$1"
  [[ -z $(find runtime dist-novosense ! -type f ! -type d -print -quit) ]] || die 'invalid Canvas file type'
  find runtime dist-novosense -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum --
)

build_canvas() (
  local patch_dir="$repo/patches/analog-canvas" upstream="$repo/upstream/analog-canvas"
  local target="$dist/runtime/analog-canvas" key cached
  key=$({
    printf '%s\n' "$canvas_version" "$canvas_commit" "$actual_node" "$actual_pnpm"
    cd -- "$patch_dir"
    find . -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum --
  } | sha256sum)
  cached="$cache/analog-canvas-${key%% *}"
  exec {canvas_lock}<"$cache"
  flock -x -w 960 "$canvas_lock" || die 'timed out waiting for the Analog Canvas cache'
  if [[ ! -f $cached/SHA256SUMS ]]; then
    [[ $(git -C "$upstream" rev-parse HEAD) == "$canvas_commit" &&
       $(node -p 'require(process.argv[1]).version' "$upstream/package.json") == "$canvas_version" ]] ||
      die 'Analog Canvas checkout does not match config/versions.lock.yaml'
    log "building Analog Canvas $canvas_version @ $canvas_commit"
    export NOVOSENSE_PNPM_BIN="$dist/runtime/pnpm/node_modules/pnpm/bin/pnpm.cjs"
    install_with_local_cache node "$patch_dir/build-offline-analog-canvas.mjs" --stage-dir "$work/canvas-stage" \
      --out "$work/canvas-dist" "${offline_args[@]}"
    mkdir -p -- "$cached"
    cp -a -- "$work/canvas-dist/"{runtime,dist-novosense} "$cached/"
    canvas_checksums "$work/canvas-dist" > "$cached/SHA256SUMS.tmp"
    mv -- "$cached/SHA256SUMS.tmp" "$cached/SHA256SUMS"
  fi
  log "checking Analog Canvas $canvas_version cache and offline editor"
  mkdir -- "$target"
  cp -a -- "$cached/"{runtime,dist-novosense} "$target/"
  canvas_checksums "$target" | cmp -- - "$cached/SHA256SUMS" || die "invalid Canvas cache: $cached"
  [[ -f $target/runtime/index.mjs && -f $target/runtime/node-agent-relay.mjs ]] || die 'missing Canvas runtime'
  node --input-type=module - "$patch_dir" "$target" <<'NODE'
const [patchDir, target] = process.argv.slice(2);
const { verifyEditor } = await import(`${patchDir}/verify-editor.mjs`);
verifyEditor(`${target}/dist-novosense`);
NODE
  chmod -R a+rX,go-w -- "$target"
)
build_canvas

build_genui() (
  local archive=$1 version=$2 patch_dir="$repo/$genui_patch" offline=true
  local filename=${archive##*/} cached="$cache/dsh-genui-dist/${archive##*/}"
  # The verifier executes bundle code. Check the pinned bytes in our private
  # staging directory before running it, even on a warm cache.
  if [[ -f $cached && ! -L $cached ]] && cp -- "$cached" "$archive" &&
      [[ $(sha256sum < "$archive") == "$genui_sha256 "* ]]; then
    log "using verified GenUI cache $cached"
  else
    log "rebuilding offline GenUI from $cache/dsh-genui-src"
    install_with_local_cache node "$patch_dir/build-offline-dsh-genui.mjs" --offline \
      --src "$cache/dsh-genui-src" --out "$work/genui" --pnpm "$dist/runtime/pnpm/bin/pnpm"
    mv -fT -- "$work/genui/$filename" "$archive"
    [[ $(sha256sum < "$archive") == "$genui_sha256 "* ]] || die 'GenUI archive differs from the offline lock'
  fi
  bounded node "$patch_dir/verify.mjs" "$archive"
  tar -xzOf "$archive" package/package.json | node -e '
    const pkg = JSON.parse(require("node:fs").readFileSync(0));
    if (pkg.version !== process.argv[1] || pkg.novosense?.revision !== process.argv[2] ||
        pkg.novosense.fenceSection !== "minimal") throw Error("GenUI package does not match lock or default policy");
  ' "$version" "$genui_commit"
)

names=(dsh-better-sidebar dshmarket novosense-design-library novosense-brand novosense-account-admin novosense-skill-hub novosense-sim novosense-analog-canvas dsh-context @changfenhuang/dsh-genui novosense-svg-preview novosense-feedback)
archives=()
for name in "${names[@]}"; do
  version=$(locked_plugin_version "$name")
  filename=${name#@}
  archive="$tarballs/${filename//\//-}-$version.tgz"
  case $name in
    dsh-better-sidebar) build_plugin "$repo/upstream/DSH-better-sidebar" "$name" "$version" ws yaml ;;
    dshmarket) build_plugin "$repo/upstream/dsh-market" "$name" "$version" js-yaml argparse undici ;;
    @changfenhuang/dsh-genui) build_genui "$archive" "$version" ;;
    dsh-context)
      bounded node "$repo/patches/dsh-context/build-offline-dsh-context.mjs" --out "$archive" \
        --cache-dir "$repo/upstream/dsh-context-cache" --base-dsh-dir "$dist/dsh" ;;
    *) build_plugin "$repo/plugins/$name" "$name" "$version" ;;
  esac
  # pnpm keys local dependencies by path. A rebuilt patch can keep the upstream
  # version, so give different contents different paths across deployments.
  digest=$(sha256sum < "$archive")
  revision="${archive%.tgz}-${digest:0:12}.tgz"
  mv -- "$archive" "$revision"
  archives+=("$revision")
done

node - "$offline_dir" "${archives[@]#"$offline_dir/"}" <<'NODE'
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const [dir, ...tarballs] = process.argv.slice(2);
const updated = new Date().toISOString().slice(0, 10);
const entries = [
  ['dsh-better-sidebar', 'omdsh-dev', 'https://github.com/omdsh-dev/DSH-better-sidebar',
    'Enhanced sidebar'],
  ['dshmarket', '插件市场社区', 'https://github.com/dsh-market/dsh-market',
    'Plugin market'],
  ['novosense-design-library', 'novosense', 'https://github.com/Lzy23321/novosense-analog-agent/tree/main/plugins/novosense-design-library',
    'Virtuoso design library sidebar and circuit citation'],
  ['novosense-brand', 'novosense', 'https://github.com/Lzy23321/novosense-analog-agent/tree/main/plugins/novosense-brand',
    'NovaLab branding'],
  ['novosense-account-admin', 'novosense', 'https://github.com/Lzy23321/novosense-analog-agent/tree/main/plugins/novosense-account-admin',
    'Accounts and company usage'],
  ['novosense-skill-hub', 'novosense', 'https://github.com/Lzy23321/novosense-analog-agent/tree/main/plugins/novosense-skill-hub',
    'Enterprise skill governance and hub'],
  ['novosense-sim', 'novosense', 'https://github.com/Lzy23321/novosense-analog-agent/tree/main/plugins/novosense-sim',
    'Host-managed Spectre runner and headless PDK CDF netlist engine'],
  ['novosense-analog-canvas', 'novosense', 'https://github.com/Lzy23321/novosense-analog-agent/tree/main/plugins/novosense-analog-canvas',
    'Offline schematic editor and session-authorized circuit tools'],
  ['dsh-context', 'bowenliang123', 'https://github.com/bowenliang123/dsh-context',
    'Balance and context usage'],
  ['@changfenhuang/dsh-genui', 'omdsh-dev', 'https://github.com/omdsh-dev/dsh-genui',
    'Offline interactive charts and forms'],
  ['novosense-svg-preview', 'novosense', 'https://github.com/Lzy23321/novosense-analog-agent/tree/main/plugins/novosense-svg-preview',
    'Safe SVG preview and export'],
  ['novosense-feedback', 'novosense', 'https://github.com/Lzy23321/novosense-analog-agent/tree/main/plugins/novosense-feedback',
    'Local feedback, BUG diagnosis and admin triage'],
];
const hostDeps = deps => Object.fromEntries(Object.entries(deps ?? {}).filter(([key]) => key.startsWith('@deepseek-ai/')));
if (tarballs.length !== entries.length) throw new Error('Offline archive count differs from plugin list');
const plugins = entries.map(([name, owner, url, en], index) => {
  const tarball = tarballs[index];
  const manifest = JSON.parse(execFileSync('tar', ['-xzOf', path.join(dir, tarball), 'package/package.json']));
  const { version } = manifest;
  // Keep only the declarations consumed by dshmarket's manifestFacts().
  const offlineManifest = {
    name: manifest.name, version, engines: { dsh: manifest.engines?.dsh },
    dsh: { engines: { dsh: manifest.dsh?.engines?.dsh } },
    peerDependencies: hostDeps(manifest.peerDependencies), dependencies: hostDeps(manifest.dependencies),
  };
  const zh = name === '@changfenhuang/dsh-genui'
    ? JSON.parse(execFileSync('tar', ['-xzOf', path.join(dir, tarball), 'package/locale/zh.json'])).meta.description
    : manifest.description;
  if (manifest.name !== name || !zh) throw new Error('Invalid offline manifest: ' + tarball);
  return {
    name, owner, url, category: 'tools', description: { zh, en }, npm: name, install: name,
    added: updated, version, tarball: './' + tarball, offlineManifest,
  };
});
fs.writeFileSync(path.join(dir, 'installed-manifest.json'), JSON.stringify({ plugins }, null, 2) + '\n');
const discoverable = new Set(['dsh-better-sidebar', 'novosense-design-library', 'novosense-skill-hub', 'novosense-sim', 'novosense-analog-canvas', 'dsh-context', '@changfenhuang/dsh-genui', 'novosense-svg-preview']);
const marketPlugins = plugins.filter(plugin => discoverable.has(plugin.name));
const catalog = {
  updated, count: marketPlugins.length, label: { zh: '纳芯智研离线插件库', en: 'Novosense offline plugins' },
  categories: { tools: { zh: '工具', en: 'Tools' } }, plugins: marketPlugins,
};
fs.writeFileSync(path.join(dir, 'plugins.json'), JSON.stringify(catalog, null, 2) + '\n');
NODE
(cd -- "$offline_dir" && sha256sum -- installed-manifest.json plugins.json tarballs/*.tgz > SHA256SUMS)

log 'testing offline plugin installation with an empty home, store and package cache'
mkdir -- "$work/smoke-home"
env -i PATH="$PATH" HOME="$work/smoke-home" DSH_HOME="$work/smoke-home/dsh" \
  XDG_CACHE_HOME="$work/smoke-home/cache" XDG_CONFIG_HOME="$work/smoke-home/config" \
  XDG_DATA_HOME="$work/smoke-home/data" PNPM_CONFIG_STORE_DIR="$work/smoke-home/store" \
  PNPM_CONFIG_OFFLINE=true DSH_TELEMETRY_MODE=DISABLED CI=true \
  HTTP_PROXY=http://127.0.0.1:1 HTTPS_PROXY=http://127.0.0.1:1 ALL_PROXY=http://127.0.0.1:1 NO_PROXY= \
  http_proxy=http://127.0.0.1:1 https_proxy=http://127.0.0.1:1 all_proxy=http://127.0.0.1:1 no_proxy= \
  timeout --kill-after=10s 3m "$dsh_bin" plugin --profile web add --offline --ignore-scripts \
    "${archives[@]}" 2>&1 | tee "$work/smoke-install.log"
if grep -Fq 'Issues with peer dependencies found' "$work/smoke-install.log"; then
  die 'Offline plugin install reported unresolved peer dependencies'
fi
profile="$work/smoke-home/dsh/profiles/web"
# Resolve actual public DSH exports, including named ESM imports, before publishing.
ln -s "$dist/dsh/node_modules" "$work/smoke-home/node_modules"
env -i PATH="$PATH" HOME="$work/smoke-home" DSH_HOME="$work/smoke-home/dsh" \
  timeout 30s node --input-type=module -e 'await import(process.argv[1])' "$profile/node_modules/dsh-better-sidebar/lib/index.js"
node - "$profile" "$offline_dir/installed-manifest.json" <<'NODE'
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const [profile, catalog] = process.argv.slice(2);
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const bundles = read(path.join(profile, 'package.json')).dsh.profile.bundles;
for (const { name, version } of read(catalog).plugins) {
  const deps = { 'dsh-better-sidebar': ['ws', 'yaml'], dshmarket: ['js-yaml', 'undici'], 'dsh-context': ['zod'] }[name] ?? [];
  const manifest = path.join(profile, 'node_modules', name, 'package.json');
  if (read(manifest).version !== version || !bundles.includes(name)) {
    throw new Error('Offline installation did not enable ' + name + '@' + version);
  }
  const resolve = createRequire(manifest).resolve;
  for (const dep of deps) resolve(dep);
  if (name === 'dshmarket') createRequire(resolve('js-yaml')).resolve('argparse');
}
NODE

install -m 755 -- "$repo/scripts/novosense-dsh" "$dist/bin/novalab"
install -m 644 -- "$repo/scripts/cluster-admin.py" "$dist/bin/cluster-admin.py"
install -m 755 -- "$repo/scripts/novosense-firefox" "$dist/bin/novalab-firefox"
ln -s -- novalab "$dist/bin/novosense-dsh"
ln -s -- novalab-firefox "$dist/bin/novosense-firefox"
if [[ -f $repo/scripts/check-env.sh ]]; then
  install -m 755 -- "$repo/scripts/check-env.sh" "$dist/scripts/check-env.sh"
  install -m 644 -- "$repo/scripts/version-lock.sh" "$dist/scripts/version-lock.sh"
fi
if [[ -f $repo/scripts/build-cadence-index.sh ]]; then
  install -m 755 -- "$repo/scripts/build-cadence-index.sh" "$dist/scripts/build-cadence-index.sh"
fi
if [[ -f $repo/runtime/virtuoso/novosense_bridge_autoload.il ]]; then
  install -d -m 755 -- "$dist/runtime/virtuoso"
  install -m 644 -- "$repo/runtime/virtuoso/novosense_bridge_autoload.il" "$dist/runtime/virtuoso/novosense_bridge_autoload.il"
fi
if [[ -f $repo/scripts/pack-corporate-skills.mjs && -d $repo/skills/corporate ]]; then
  log 'linting and packing corporate skills into offline base'
  bounded node "$repo/scripts/pack-corporate-skills.mjs" --src "$repo/skills/corporate" --out "$dist/skills-packages"
  mkdir -p -- "$dist/skills-default/current"
  for archive in "$dist/skills-packages/"*.novosense-skill.tgz; do
    tar -xzf "$archive" --no-same-owner --no-same-permissions -C "$dist/skills-default/current"
  done
  node - "$dist" <<'NODE'
const fs = require('node:fs');
const path = require('node:path');
const dist = process.argv[2];
const { skills } = JSON.parse(fs.readFileSync(path.join(dist, 'skills-packages', 'manifest.json'), 'utf8'));
const registry = skills.map(({ name, title, category, tier }) => ({
  name, title, category, tier, version: '1', author: 'Novosense',
}));
fs.writeFileSync(path.join(dist, 'skills-default', 'registry.json'), JSON.stringify(registry, null, 2) + '\n');
NODE
fi
shopt -s nullglob
config_files=("$repo"/config/*)
if (( ${#config_files[@]} )); then cp -a -- "${config_files[@]}" "$dist/config/"; fi
check_tree "$dist"
check_private_keys "$dist/config" "$dist/bin" "$dist/scripts"

built_at=$(date -u +'%Y-%m-%dT%H:%M:%SZ')
{
  printf 'novosense-analog-agent-base\nbuilder=build-base.sh\n'
  printf 'built_at=%s\nnode=%s\npnpm=%s\ndsh=%s\n' "$built_at" "${actual_node#v}" "$actual_pnpm" "$dsh_version"
  printf 'ime=%s\n' "$ime_status"
  if [[ $build_ime == true ]]; then
    printf 'ime_marker=%s/IME_MARKER\n' "$ime_path"
  fi
  if [[ $build_firefox == true ]]; then
    printf 'firefox=%s\nfirefox_lang=%s\nfirefox_path=%s\n' "$firefox_version" "$firefox_lang" "$firefox_path"
  fi
  printf 'python=%s\n' "$python_status"
  if [[ $build_python == true ]]; then
    printf 'python_marker=%s/PYTHON_MARKER\n' "$python_path"
  fi
  if [[ -f $dist/runtime/node/lib/libatomic.so.1 ]]; then
    printf 'libatomic=runtime/node/lib/libatomic.so.1\n'
  fi
  if [[ -f $dist/runtime/rsvg/lib64/librsvg-2.so.2 ]]; then
    printf 'rsvg_lib=runtime/rsvg/lib64/librsvg-2.so.2\n'
  fi
  if [[ -f $dist/runtime/fonts/FONTS_MARKER ]]; then
    printf 'fonts_marker=runtime/fonts/FONTS_MARKER\n'
  fi
} > "$dist/manifest/BASE_MARKER"
cat > "$dist/manifest/versions.lock.yaml" <<EOF
builtAt: "$built_at"
node: "${actual_node#v}"
pnpm: "$actual_pnpm"
dsh: "$dsh_version"
analogCanvas: "$canvas_version"
analogCanvasCommit: "$canvas_commit"
dshGenuiCommit: "$genui_commit"
dshGenuiPatchDir: "$genui_patch"
dshGenuiOfflineSha256: "$genui_sha256"
plugins:
EOF
{
  for index in "${!names[@]}"; do
    name=${names[$index]}
    archive=${archives[$index]}
    digest=$(sha256sum < "$archive")
    key=$name
    if [[ $name == @*/* ]]; then key="\"$name\""; fi
    printf '  %s:\n    version: "%s"\n    tarball: "%s"\n    sha256: "%s"\n' \
      "$key" "$(locked_plugin_version "$name")" "${archive#"$dist/"}" "${digest%% *}"
  done
  if [[ $build_firefox == true ]]; then
    printf 'firefox: "%s"\nfirefoxLang: "%s"\nfirefoxPath: "%s"\n' "$firefox_version" "$firefox_lang" "$firefox_path"
  fi
  printf 'python:\n  enabled: %s\n' "$build_python"
  if [[ $build_python == true ]]; then
    printf '  path: "%s"\n' "$python_path"
    awk -F= '$1 ~ /^(python|release|sha256)$/ {
      printf "  %s: \"%s\"\n", $1, $2
    }' "$dist/$python_path/PYTHON_MARKER"
  fi
  printf 'ime:\n  enabled: %s\n' "$build_ime"
  if [[ $build_ime == true ]]; then
    printf '  path: "%s"\n' "$ime_path"
    awk -F= '$1 ~ /^(ibus|ibus_rime|librime|rime_ice|dbus)$/ {
      printf "  %s: \"%s\"\n", $1, $2
    }' "$dist/$ime_path/IME_MARKER"
  fi
} >> "$dist/manifest/versions.lock.yaml"
(cd -- "$dist" && find . -type f ! -path './manifest/SHA256SUMS' -print0 |
  LC_ALL=C sort -z | xargs -0 sha256sum -- > manifest/SHA256SUMS)

# Publish only after all checks pass. Rename on the same filesystem and retain
# the previous base until the new directory is in place.
exec {publish_lock}<"$(dirname -- "$output")"
flock -x -w 30 "$publish_lock" || die "timed out waiting to publish $output"
managed_output
if [[ -d $output ]]; then
  previous_mode=$(stat -c %a -- "$output")
  chmod u+w -- "$output"
  mv -T -- "$output" "$stage/previous"
fi
mv -T -- "$dist" "$output"
log "base ready at $output"
