#!/usr/bin/env bash
# Run from any directory in a development checkout with the plugin dependencies installed.
set -euo pipefail
unset LD_LIBRARY_PATH LD_PRELOAD
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
base="$PWD/.runtime/base-dist"
if [[ -s ${NVM_DIR:-$HOME/.nvm}/nvm.sh ]]; then
  source "${NVM_DIR:-$HOME/.nvm}/nvm.sh" --no-use
  nvm use 24
fi
[[ ! -d $base/runtime/pnpm/bin ]] || export PATH="$base/runtime/pnpm/bin:$PATH"

printf '\n检查仓库脚本语法\n'
git ls-files -co --exclude-standard -z -- '*.sh' '*.mjs' '*.cjs' '*.js' scripts/novosense-{dsh,firefox,mock-fasthub} |
  while IFS= read -r -d '' file; do
    case $file in
      *.sh|scripts/novosense-dsh|scripts/novosense-firefox) bash -n "$file" ;;
      *) node --check "$file" ;;
    esac
  done

for plugin in novosense-{brand,design-library,account-admin,skill-hub,sim}; do
  printf '\n检查 %s\n' "$plugin"
  (cd -- "plugins/$plugin" && pnpm typecheck && pnpm test)
done

node --test patches/dsh-branding/test-{dsh-branding,dshmarket-branding}.mjs
node --test scripts/tests/*.test.mjs
if [[ -d $base ]]; then
  NOVOSENSE_BASE_DIR="$base" node patches/dsh-context/verify-offline-dsh-context.mjs
else
  printf '跳过 dsh-context 离线验收，尚无 .runtime/base-dist\n'
fi
