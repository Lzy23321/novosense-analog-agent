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
if [[ -z "$base" && -x "$script_dir/../runtime/node/bin/node" ]]; then base=$(cd -- "$script_dir/.." && pwd -P); fi
names=() statuses=() details=() failed=0
add(){ names+=("$1"); statuses+=("$2"); details+=("$3"); [[ "$2" == ok ]] || failed=1; }
has(){ command -v "$1" >/dev/null 2>&1; }
os=$(uname -s 2>/dev/null || echo unknown); arch=$(uname -m 2>/dev/null || echo unknown)
[[ $os == Linux ]] && add os ok Linux || add os fail "Expected Linux, found $os"
[[ $arch == x86_64 ]] && add architecture ok "$arch" || add architecture fail "Expected x86_64, found $arch"
glibc=$(ldd --version 2>&1 | head -n1 || true)
[[ -n $glibc ]] && add glibc ok "$glibc" || add glibc fail "ldd unavailable"
uid=$(id -u 2>/dev/null || echo unknown); user=$(id -un 2>/dev/null || echo unknown)
add identity ok "uid=$uid user=$user"
if [[ -n $base ]]; then
 base=$(cd -- "$base" 2>/dev/null && pwd -P) || { add base fail "Base path inaccessible"; base=; }
 if [[ -n $base ]]; then
  add base ok "$base"
  node=$base/runtime/node/bin/node; pnpm=$base/runtime/pnpm/bin/pnpm
  if [[ -x $node ]]; then v=$("$node" --version 2>/dev/null || true); [[ $v == v26.13.1 ]] && add runtime_node ok "$v" || add runtime_node fail "Expected v26.13.1, found ${v:-unavailable}"; else add runtime_node fail "Missing executable $node"; fi
  if [[ -x $pnpm ]]; then v=$("$pnpm" --version 2>/dev/null || true); [[ -n $v ]] && add runtime_pnpm ok "$v" || add runtime_pnpm fail "pnpm not runnable"; else add runtime_pnpm fail "Missing executable $pnpm"; fi
  py=$base/runtime/python/bin/python3
  if [[ -x $py ]]; then v=$("$py" --version 2>/dev/null || true); [[ $v == Python\ 3.11.* ]] && add runtime_python ok "$v" || add runtime_python fail "Unexpected Python: ${v:-unavailable}"; fi
  firefox=$base/runtime/firefox/firefox
  if [[ -e $firefox || -L $firefox ]]; then
   if [[ ! -f $firefox || ! -x $firefox ]]; then
    add runtime_firefox fail "Bundled Firefox is not executable"
   elif v=$(timeout 30s "$firefox" --version 2>/dev/null) &&
     [[ $v =~ ^Mozilla\ Firefox\ [0-9]+(\.[0-9]+)+([a-z][a-z0-9]*)?$ ]]; then
    add runtime_firefox ok "$v"
   else
    add runtime_firefox fail "Firefox --version failed or returned an unexpected result"
   fi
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
tmp=/tmp/novosense-analog-agent-$user
if mkdir -p -m 0700 -- "$tmp" 2>/dev/null && [[ -w $tmp ]]; then add temp_directory ok "$tmp is writable"; else add temp_directory fail "$tmp is not writable"; fi
if [[ $json == true ]]; then
 printf '{"ok":%s,"checks":[' "$([[ $failed == 0 ]] && echo true || echo false)"
 for i in "${!names[@]}"; do ((i==0)) || printf ','; printf '{"name":"%s","status":"%s","detail":"%s"}' "${names[$i]}" "${statuses[$i]}" "${details[$i]}"; done
 printf ']}\n'
else
 for i in "${!names[@]}"; do printf '%-18s %-4s %s\n' "${names[$i]}" "${statuses[$i]}" "${details[$i]}"; done
 ((failed==0)) && echo "Environment check passed." || echo "Environment check failed."
fi
((failed==0)) && exit 0 || exit 3
