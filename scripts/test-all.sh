#!/usr/bin/env bash
# Run from any directory in a development checkout with the plugin dependencies installed.
set -euo pipefail
unset LD_LIBRARY_PATH LD_PRELOAD
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
export NOVOSENSE_TEST_MODE=${MODE:-dev}
case $NOVOSENSE_TEST_MODE in
  dev|release) ;;
  *) printf 'MODE 必须为 dev 或 release\n' >&2; exit 2 ;;
esac
base=$(realpath -m -- "${NOVOSENSE_BASE_DIR:-$PWD/.runtime/base-dist}")
export NOVOSENSE_BASE_DIR="$base"
printf '验收模式：%s；目标底座：%s\n' "$NOVOSENSE_TEST_MODE" "$base"
if [[ -s ${NVM_DIR:-$HOME/.nvm}/nvm.sh ]]; then
  source "${NVM_DIR:-$HOME/.nvm}/nvm.sh" --no-use
  nvm use 24
fi
if [[ -x $base/runtime/pnpm/bin/pnpm ]]; then
  export PATH="$base/runtime/pnpm/bin:$PATH"
elif ! command -v pnpm >/dev/null; then
  export PATH="$PWD/.runtime/base-dist/runtime/pnpm/bin:$PATH"
fi

printf '\n检查仓库脚本语法\n'
git ls-files -co --exclude-standard -z -- '*.sh' '*.mjs' '*.cjs' '*.js' '*.py' scripts/novosense-{dsh,firefox,mock-fasthub} |
  while IFS= read -r -d '' file; do
    case $file in
      *.sh|scripts/novosense-dsh|scripts/novosense-firefox) bash -n "$file" ;;
      *.py) python3.11 -I -c 'import sys; from pathlib import Path; source = Path(sys.argv[1]); compile(source.read_bytes(), str(source), "exec")' "$file" ;;
      *) node --check "$file" ;;
    esac
  done

canvas_node=node
if [[ -x $base/runtime/node/bin/node ]]; then canvas_node="$base/runtime/node/bin/node"; fi
canvas_dist="$base/runtime/analog-canvas"
if [[ $NOVOSENSE_TEST_MODE == dev && ! -d $canvas_dist ]]; then
  canvas_dist="$PWD/.runtime/cache/analog-canvas-dist"
  if [[ ! -d $canvas_dist ]]; then canvas_dist="$PWD/.runtime/cache/analog-canvas-build/dist"; fi
  canvas_dist=${NOVOSENSE_ANALOG_CANVAS_DIST:-${ANALOG_CANVAS_DIST:-$canvas_dist}}
fi
for plugin in novosense-{brand,design-library,account-admin,skill-hub,sim,analog-canvas,svg-preview,prompt-polish}; do
  printf '\n检查 %s\n' "$plugin"
  (
    if [[ $plugin == novosense-analog-canvas ]]; then
      if [[ $canvas_node != node ]]; then export PATH="$base/runtime/node/bin:$PATH"; fi
      export NOVOSENSE_ANALOG_CANVAS_DIST="$canvas_dist"
    fi
    cd -- "plugins/$plugin"
    pnpm typecheck && pnpm build && pnpm test
  )
done

ANALOG_CANVAS_DIST="$canvas_dist" "$canvas_node" --test patches/dsh-branding/test-{dsh-branding,dshmarket-branding}.mjs patches/analog-canvas/test-analog-canvas-runtime.mjs
node --test scripts/tests/*.test.mjs
if [[ -x $base/dsh/node_modules/.bin/dsh && -x $base/runtime/node/bin/node && -x $base/runtime/pnpm/bin/pnpm ]]; then
  if [[ $NOVOSENSE_TEST_MODE == release ]]; then
    ./scripts/check-env.sh --base "$base"
  fi
  node patches/dsh-context/verify-offline-dsh-context.mjs
elif [[ $NOVOSENSE_TEST_MODE == release ]]; then
  printf 'FAIL: dsh-context 离线验收缺少底座 DSH、Node 或 pnpm：%s\n' "$base" >&2
  exit 1
else
  printf 'SKIPPED(dev): dsh-context 离线验收缺少底座 DSH、Node 或 pnpm：%s\n' "$base"
fi
