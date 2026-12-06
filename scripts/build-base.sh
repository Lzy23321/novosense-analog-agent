#!/usr/bin/env bash
set -Eeuo pipefail
unset LD_LIBRARY_PATH LD_PRELOAD NODE_OPTIONS NODE_PATH
umask 022

repo=$(cd -- "$(dirname -- "$(realpath -e -- "$0")")/.." && pwd -P)
output="$repo/.runtime/base-dist"
cache="$repo/.runtime/cache"
node_version=26.13.1
dsh_version=0.2.3-alpha.3
pnpm_version=11.16.0
sidebar_version=0.34.0-alpha.3
market_version=1.86.0
offline=false
build_ime=true

die() { printf 'build-base: %s\n' "$*" >&2; exit 1; }
log() { printf 'build-base: %s\n' "$*" >&2; }

while (( $# )); do
  case "$1" in
    --output|--cache|--node-version|--dsh-version)
      [[ -n ${2:-} && $2 != --* ]] || die "$1 requires a value"
      case "$1" in
        --output) output=$2 ;;
        --cache) cache=$2 ;;
        --node-version) node_version=${2#v} ;;
        --dsh-version) dsh_version=$2 ;;
      esac
      shift 2
      ;;
    --offline) offline=true; shift ;;
    --skip-ime) build_ime=false; shift ;;
    -h|--help)
      printf '%s\n' 'Usage: build-base.sh [--output DIR] [--cache DIR] [--offline]' \
        '                     [--node-version VER] [--dsh-version VER] [--skip-ime]' \
        'Offline builds require the Node archive and populated npm and pnpm caches.'
      exit 0
      ;;
    *) die "unknown argument: $1" ;;
  esac
done

[[ $node_version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "invalid Node version: $node_version"
[[ $dsh_version =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z]+([.-][0-9A-Za-z]+)*)?$ ]] ||
  die "invalid DSH version: $dsh_version"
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

archive_name="node-v$node_version-linux-x64.tar.xz"
archive="$cache/$archive_name"
node_url="https://nodejs.org/dist/v$node_version"
if [[ ! -f $archive ]]; then
  [[ $offline == false ]] || die "Node archive missing from cache: $archive"
  log "downloading Node $node_version"
  download=$(mktemp -d -- "$cache/.node-download.XXXXXX")
  curl_flags=(--fail --silent --show-error --location --connect-timeout 15 --max-time 180 --retry 2)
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
  export PNPM_CONFIG_OFFLINE=true npm_config_offline=true
  export HTTP_PROXY=http://127.0.0.1:1 HTTPS_PROXY=http://127.0.0.1:1 ALL_PROXY=http://127.0.0.1:1 NO_PROXY=
  export http_proxy=$HTTP_PROXY https_proxy=$HTTPS_PROXY all_proxy=$ALL_PROXY no_proxy=
fi
bounded() { timeout --kill-after=10s 15m "$@"; }

actual_node=$(timeout 30s node --version)
[[ $actual_node == "v$node_version" ]] || die "unexpected Node version: $actual_node"
log "installing pnpm $pnpm_version and DSH $dsh_version"
printf '%s\n' '{"name":"novosense-pnpm-runtime","private":true}' > "$dist/runtime/pnpm/package.json"
printf '%s\n' '{"name":"novosense-dsh-runtime","private":true}' > "$dist/dsh/package.json"
(cd -- "$dist/runtime/pnpm" && bounded npm install --save-exact --omit=dev --ignore-scripts "${offline_args[@]}" "pnpm@$pnpm_version")
(cd -- "$dist/dsh" && bounded npm install --save-exact --omit=dev --ignore-scripts "${offline_args[@]}" "@deepseek-ai/dsh@$dsh_version")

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

  if [[ $name == dsh-better-sidebar ]]; then
    # Use the base's pnpm without fetching the CLI version named by upstream.
    node -e '
      const fs = require("node:fs");
      const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
      pkg.packageManager = "pnpm@" + process.argv[1];
      fs.writeFileSync("package.json", JSON.stringify(pkg, null, 2) + "\n");
    ' "$pnpm_version"
    bounded pnpm install --frozen-lockfile --ignore-scripts "${offline_args[@]}"
    bounded pnpm run build
    [[ -f lib/index.js && -f lib/clues.js && -f lib/client.js ]] || die "$name build output missing"
  else
    bounded npm ci --ignore-scripts "${offline_args[@]}"
    bounded npm run build
    [[ -f lib/index.js && -f client/client.js ]] || die "$name build output missing"
  fi

  # Copy only production modules selected from the locked build, dereferencing pnpm's links.
  for dep in "$@"; do
    [[ -f node_modules/$dep/package.json ]] || die "$name runtime dependency missing: $dep"
    cp -aL -- "node_modules/$dep" "$prod/$dep"
  done
  mv -- node_modules "$work/$name-dev"
  mv -- "$prod" node_modules

  node - "$name" "$version" "$lifecycle_scripts" <<'NODE'
const fs = require('node:fs');
const [name, version, lifecycle] = process.argv.slice(2);
const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
if (pkg.name !== name || pkg.version !== version) {
  throw new Error('Unexpected plugin version: ' + pkg.name + '@' + pkg.version);
}
for (const script of lifecycle.split(' ')) delete pkg.scripts?.[script];
if (name === 'dshmarket') {
  pkg.engines = { ...pkg.engines, dsh: '^0.2.3-alpha.3' };
  const undici = JSON.parse(fs.readFileSync('node_modules/undici/package.json', 'utf8'));
  if (undici.version !== '7.30.2') throw new Error('Unexpected undici version: ' + undici.version);
  pkg.dependencies.undici = undici.version;
}
delete pkg.bundleDependencies;
pkg.bundledDependencies = Object.keys(pkg.dependencies);
fs.writeFileSync('package.json', JSON.stringify(pkg, null, 2) + '\n');
NODE

  package="$name-$version.tgz"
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
    [[ -f $archive/lib/clues.js && -f $archive/lib/client.js ]] || die "$package is missing sidebar assets"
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

build_plugin "$repo/upstream/DSH-better-sidebar" dsh-better-sidebar "$sidebar_version" ws yaml
build_plugin "$repo/upstream/dsh-market" dshmarket "$market_version" js-yaml argparse undici
sidebar_tar="dsh-better-sidebar-$sidebar_version.tgz"
market_tar="dshmarket-$market_version.tgz"

# dshmarket resolves a local catalog's tarball field relative to plugins.json.
node - "$offline_dir" "$sidebar_tar" "$market_tar" <<'NODE'
const fs = require('node:fs');
const path = require('node:path');
const [dir, ...tarballs] = process.argv.slice(2);
const updated = new Date().toISOString().slice(0, 10);
const entries = [
  ['dsh-better-sidebar', 'omdsh-dev', 'https://github.com/omdsh-dev/DSH-better-sidebar',
    { zh: '增强侧栏', en: 'Enhanced sidebar' }],
  ['dshmarket', 'dsh-market', 'https://github.com/dsh-market/dsh-market',
    { zh: '插件市场', en: 'Plugin market' }],
];
const plugins = entries.map(([name, owner, url, description], index) => {
  const tarball = tarballs[index];
  const version = tarball.slice(name.length + 1, -4);
  return {
    name, owner, url, category: 'tools', description, npm: name, install: name,
    added: updated, version, tarball: './tarballs/' + tarball,
  };
});
const catalog = {
  updated, count: plugins.length, label: { zh: '纳芯微离线插件', en: 'Novosense offline plugins' },
  categories: { tools: { zh: '工具', en: 'Tools' } }, plugins,
};
fs.writeFileSync(path.join(dir, 'plugins.json'), JSON.stringify(catalog, null, 2) + '\n');
NODE
(cd -- "$offline_dir" && sha256sum -- plugins.json "tarballs/$sidebar_tar" "tarballs/$market_tar" > SHA256SUMS)

log 'testing offline plugin installation with an empty home, store and package cache'
mkdir -- "$work/smoke-home"
env -i PATH="$PATH" HOME="$work/smoke-home" DSH_HOME="$work/smoke-home/dsh" \
  XDG_CACHE_HOME="$work/smoke-home/cache" XDG_CONFIG_HOME="$work/smoke-home/config" \
  XDG_DATA_HOME="$work/smoke-home/data" PNPM_CONFIG_STORE_DIR="$work/smoke-home/store" \
  PNPM_CONFIG_OFFLINE=true DSH_TELEMETRY_MODE=DISABLED CI=true \
  HTTP_PROXY=http://127.0.0.1:1 HTTPS_PROXY=http://127.0.0.1:1 ALL_PROXY=http://127.0.0.1:1 NO_PROXY= \
  http_proxy=http://127.0.0.1:1 https_proxy=http://127.0.0.1:1 all_proxy=http://127.0.0.1:1 no_proxy= \
  timeout --kill-after=10s 3m "$dsh_bin" plugin --profile web add --offline --ignore-scripts \
    "$tarballs/$sidebar_tar" "$tarballs/$market_tar"
profile="$work/smoke-home/dsh/profiles/web"
node - "$profile" "$sidebar_version" "$market_version" <<'NODE'
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const [profile, sidebarVersion, marketVersion] = process.argv.slice(2);
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const bundles = read(path.join(profile, 'package.json')).dsh.profile.bundles;
for (const [name, version, deps] of [
  ['dsh-better-sidebar', sidebarVersion, ['ws', 'yaml']],
  ['dshmarket', marketVersion, ['js-yaml', 'undici']],
]) {
  const manifest = path.join(profile, 'node_modules', name, 'package.json');
  if (read(manifest).version !== version || !bundles.includes(name)) {
    throw new Error('Offline installation did not enable ' + name + '@' + version);
  }
  const resolve = createRequire(manifest).resolve;
  for (const dep of deps) resolve(dep);
  if (name === 'dshmarket') createRequire(resolve('js-yaml')).resolve('argparse');
}
NODE

if [[ -f $repo/scripts/novosense-dsh ]]; then
  install -m 755 -- "$repo/scripts/novosense-dsh" "$dist/bin/novosense-dsh"
fi
if [[ -f $repo/scripts/novosense-firefox ]]; then
  install -m 755 -- "$repo/scripts/novosense-firefox" "$dist/bin/novosense-firefox"
fi
if [[ -f $repo/scripts/check-env.sh ]]; then
  install -m 755 -- "$repo/scripts/check-env.sh" "$dist/scripts/check-env.sh"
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
} > "$dist/manifest/BASE_MARKER"
sidebar_hash=$(sha256sum < "$tarballs/$sidebar_tar")
market_hash=$(sha256sum < "$tarballs/$market_tar")
cat > "$dist/manifest/versions.lock.yaml" <<EOF
builtAt: "$built_at"
node: "${actual_node#v}"
pnpm: "$actual_pnpm"
dsh: "$dsh_version"
plugins:
  dsh-better-sidebar:
    version: "$sidebar_version"
    tarball: "plugins-offline/tarballs/$sidebar_tar"
    sha256: "${sidebar_hash%% *}"
  dshmarket:
    version: "$market_version"
    tarball: "plugins-offline/tarballs/$market_tar"
    sha256: "${market_hash%% *}"
EOF
{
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
