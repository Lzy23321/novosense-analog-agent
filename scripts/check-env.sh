#!/usr/bin/env bash
set -u
# 非 EDA 检查隔离 Cadence 注入的共享库路径。
unset LD_LIBRARY_PATH LD_PRELOAD
usage(){ printf 'Usage: %s [--base PATH] [--json]\n' "$0"; }
base= json=false
while (($#)); do
 case "$1" in
  --base) (($# >= 2)) || { usage >&2; exit 2; }; base=$2; shift 2;;
  --json) json=true; shift;;
  -h|--help) usage; exit 0;;
  *) usage >&2; exit 2;;
 esac
done
script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
source "$script_dir/version-lock.sh" || exit 3
if [[ -z "$base" && -x "$script_dir/../runtime/node/bin/node" ]]; then base=$(cd -- "$script_dir/.." && pwd -P); fi
names=() statuses=() details=() failed=0
add(){ names+=("$1"); statuses+=("$2"); details+=("$3"); [[ "$2" == ok ]] || failed=1; }
has(){ command -v "$1" >/dev/null 2>&1; }
check_runtime() {
 local key=$1 executable=$2 prefix=${3:-} section=${4:-} expected actual
 if ! expected=$(locked_value "$lock" "$key" "$section"); then
  add "runtime_$key" fail "Invalid version manifest: $key"
 elif [[ ! -x $executable ]] || ! actual=$(timeout 30s "$executable" --version 2>/dev/null); then
  add "runtime_$key" fail "Cannot run $executable --version"
 elif [[ $actual == "$prefix$expected" || ( $key == dsh && $actual == "dsh $expected" ) ]]; then
  add "runtime_$key" ok "$actual"
 else
  add "runtime_$key" fail "Expected $prefix$expected, found $actual"
 fi
}
os=$(uname -s 2>/dev/null || echo unknown); arch=$(uname -m 2>/dev/null || echo unknown)
[[ $os == Linux ]] && add os ok Linux || add os fail "Expected Linux, found $os"
[[ $arch == x86_64 ]] && add architecture ok "$arch" || add architecture fail "Expected x86_64, found $arch"
glibc=$(ldd --version 2>&1 | head -n1 || true)
[[ -n $glibc ]] && add glibc ok "$glibc" || add glibc fail "ldd unavailable"
uid=$(id -u 2>/dev/null || echo unknown)
if USER_KEY=$(id -un) && [[ $USER_KEY =~ ^[a-zA-Z0-9_.-]+$ ]]; then
 add identity ok "uid=$uid user=$USER_KEY"
else
 USER_KEY=
 add identity fail "Cannot determine a safe username"
fi
if [[ -n $base ]]; then
 base=$(cd -- "$base" 2>/dev/null && pwd -P) || { add base fail "Base path inaccessible"; base=; }
 if [[ -n $base ]]; then
  add base ok "$base"
  lock=$base/manifest/versions.lock.yaml
  check_runtime node "$base/runtime/node/bin/node" v
  check_runtime pnpm "$base/runtime/pnpm/bin/pnpm"
  check_runtime dsh "$base/dsh/node_modules/.bin/dsh"
  if ! grep -qx '  enabled: false' <(sed -n '/^python:$/,+1p' "$lock") || [[ -e $base/runtime/python ]]; then
   check_runtime python "$base/runtime/python/bin/python3" 'Python ' python
  fi
  if [[ -e $base/runtime/firefox ]] || grep -q '^firefox:' "$lock" || grep -q '^firefox=' "$base/manifest/BASE_MARKER"; then
   check_runtime firefox "$base/runtime/firefox/firefox" 'Mozilla Firefox '
  fi
  for d in dsh plugins-offline; do [[ -d $base/$d && -r $base/$d && -x $base/$d ]] && add "$d" ok "Readable directory" || add "$d" fail "Missing or unreadable $base/$d"; done
 fi
else
 if [[ -s $HOME/.nvm/nvm.sh ]]; then . "$HOME/.nvm/nvm.sh" >/dev/null 2>&1 || true; fi
 node=$(command -v node 2>/dev/null || true)
 [[ -n $node && $node == *'/.nvm/'* ]] && add nvm_node ok "$("$node" --version 2>/dev/null)" || add nvm_node fail "Node from ~/.nvm unavailable"
 has python3.11 && add python311 ok "$(python3.11 --version 2>&1)" || add python311 fail "python3.11 unavailable"
 has git && add git ok "$(git --version 2>&1)" || add git fail "git unavailable"
 [[ -d $script_dir/../upstream ]] && add upstream ok "upstream directory exists" || add upstream fail "upstream directory missing"
fi
if [[ -n $USER_KEY ]]; then
 tmp=/tmp/novalab-$USER_KEY
 if mkdir -p -m 0700 -- "$tmp" 2>/dev/null && [[ ! -L $tmp && -O $tmp && -w $tmp ]]; then
  add temp_directory ok "$tmp is writable"
 else
  add temp_directory fail "$tmp is not a writable directory owned by the current user"
 fi
fi
if [[ $json == true ]]; then
 printf '{"ok":%s,"checks":[' "$([[ $failed == 0 ]] && echo true || echo false)"
 for i in "${!names[@]}"; do ((i==0)) || printf ','; printf '{"name":"%s","status":"%s","detail":"%s"}' "${names[$i]}" "${statuses[$i]}" "${details[$i]}"; done
 printf ']}\n'
else
 for i in "${!names[@]}"; do printf '%-18s %-4s %s\n' "${names[$i]}" "${statuses[$i]}" "${details[$i]}"; done
 ((failed==0)) && echo "Environment check passed." || echo "Environment check failed."
fi
((failed==0)) && exit 0 || exit 3
