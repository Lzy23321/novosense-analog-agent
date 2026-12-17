#!/usr/bin/env bash
set -Eeuo pipefail
unset LD_LIBRARY_PATH LD_PRELOAD NODE_OPTIONS NODE_PATH
umask 022

repo=$(cd -- "$(dirname -- "$(realpath -e -- "$0")")/.." && pwd -P)
archive_file=""
deploy_script="$repo/scripts/deploy-base.sh"
workdir="/tmp/novalab-bare-metal-shared"
mode=""
reset_workdir=false
role="publisher"
net_mode="offline"
enable_gui=false
trusted_publisher_uid=$(stat -c %u -- "$repo")
trusted_publisher_user=$(stat -c %U -- "$repo")

marker_name=".NOVALAB_BARE_METAL_SANDBOX_MARKER"
marker_content="novalab-bare-metal-sandbox"
current_user=$(id -un)
current_uid=$(id -u)

mock_bridge_dir=""
host_proxy_pid=""
verify_script=""

die() { printf 'bare-metal-sandbox: %s\n' "$*" >&2; exit 1; }
log() { printf 'bare-metal-sandbox: %s\n' "$*" >&2; }

cleanup() {
  if [[ -n $host_proxy_pid ]] && kill -0 "$host_proxy_pid" 2>/dev/null; then
    kill "$host_proxy_pid" 2>/dev/null || true
    wait "$host_proxy_pid" 2>/dev/null || true
  fi
  if [[ -n $mock_bridge_dir && -d $mock_bridge_dir ]]; then
    rm -rf -- "$mock_bridge_dir" 2>/dev/null || true
  fi
  if [[ -n $verify_script && -f $verify_script ]]; then
    rm -f -- "$verify_script" 2>/dev/null || true
  fi
}
trap cleanup EXIT INT TERM HUP

usage() {
  cat <<'HELP'
Usage: bare-metal-sandbox.sh <--verify | --shell> [options]

Simulates the production Rocky 8.9 bare-metal environment inside bwrap:
  - Missing host RPMs: libatomic.so.1, librsvg-2.so.2, libcroco-0.6.so.3, libgbm, libibus
  - Masked /etc/ld.so.cache (prevents glibc from cheating via host cache)
  - Masked host Firefox, host IBus, host Noto CJK fonts, /eda, /opt/virtuoso-bridge-lite, and source repo
  - Clean /bin/csh environment, simulated /nashome/ns503-sim (0711), /nashome/<user> (0700), & /simulation/<user>
  - Multi-user shared sandbox for publisher (mortal) and real colleague accounts (colleague1 / colleague2)

Options:
  --verify                     Run automated end-to-end bare-metal verification (publisher only)
  --shell                      Drop into interactive /bin/csh inside the bare-metal sandbox
  --role publisher|colleague   Shell persona (default: publisher = /nashome/ns503-sim;
                               colleague = isolated /nashome/<user> for real colleague1/colleague2 accounts)
  --gui                        Pass through host X11 (/tmp/.X11-unix & DISPLAY, default :10) for bundled Firefox
  --net offline|mock|host      Network mode (default: offline):
                                 offline = --unshare-net (loopback only, no external access)
                                 mock    = --unshare-net + Unix-socket bridge to host 127.0.0.1:18080 (mock-fasthub)
                                 host    = share host network + bind real /etc/resolv.conf + forward proxy env
  --archive FILE               Path to novalab-base-*.tar.gz (fallback: novosense-analog-agent-base-*.tar.gz)
  --deploy-script FILE         Path to standalone deploy-base.sh (default: scripts/deploy-base.sh)
  --workdir DIR                Shared sandbox backing directory (default: /tmp/novalab-bare-metal-shared)
  --reset                      Remove existing workdir before starting (publisher / workdir owner only)
  -h, --help                   Show this help
HELP
}

while (( $# )); do
  case "$1" in
    --verify) mode="verify"; shift ;;
    --shell) mode="shell"; shift ;;
    --reset) reset_workdir=true; shift ;;
    --gui) enable_gui=true; shift ;;
    --role|--net|--archive|--deploy-script|--workdir)
      [[ -n ${2:-} && $2 != --* ]] || die "$1 requires a value"
      case "$1" in
        --role) role=$2 ;;
        --net) net_mode=$2 ;;
        --archive) archive_file=$2 ;;
        --deploy-script) deploy_script=$2 ;;
        --workdir) workdir=$2 ;;
      esac
      shift 2
      ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown option: $1" ;;
  esac
done

[[ -n $mode ]] || { usage; exit 2; }
[[ $role == publisher || $role == colleague ]] || die "--role must be publisher or colleague"
[[ $net_mode == offline || $net_mode == mock || $net_mode == host ]] || die "--net must be offline, mock, or host"
if [[ $mode == verify && $role == colleague ]]; then
  die "--verify can only run with --role publisher"
fi
command -v bwrap >/dev/null 2>&1 || die "bwrap is required"
command -v csh >/dev/null 2>&1 || die "csh is required"

sim_nashome=""
colleague_homes=""
sim_root=""
sim_tmp=""
sim_vartmp=""
shadow_lib64=""
shadow_fonts=""
archive_base=""

if [[ $role == colleague ]]; then
  if [[ $reset_workdir == true ]]; then
    die "--reset is only allowed for the publisher (workdir owner)"
  fi
  [[ -e $workdir && ! -L $workdir && -d $workdir ]] ||
    die "shared sandbox not initialized yet ($workdir); ask publisher (mortal) to run --role publisher first"
  workdir=$(realpath -e -- "$workdir")
  workdir_owner=$(stat -c %u -- "$workdir")
  [[ $workdir_owner == "$trusted_publisher_uid" ]] ||
    die "refusing shared sandbox not owned by trusted publisher uid=$trusted_publisher_uid (got uid=$workdir_owner): $workdir"
  [[ $(( 8#$(stat -c %a -- "$workdir") & 8#022 )) -eq 0 ]] ||
    die "refusing group/world-writable shared sandbox root: $workdir"
  [[ -f "$workdir/$marker_name" && ! -L "$workdir/$marker_name" &&
     $(stat -c %u -- "$workdir/$marker_name") == "$trusted_publisher_uid" &&
     $(( 8#$(stat -c %a -- "$workdir/$marker_name") & 8#022 )) -eq 0 ]] &&
    cmp -s -- "$workdir/$marker_name" <(printf '%s\n' "$marker_content") ||
    die "refusing unmanaged or writable workdir marker (invalid, writable, or missing $marker_name): $workdir"

  shadow_lib64="$workdir/.shadow-lib64"
  shadow_fonts="$workdir/.shadow-fonts"
  sim_nashome="$workdir/nashome"
  colleague_homes="$workdir/colleague-homes"
  sim_root="$workdir/simulation"
  sim_tmp="$workdir/sandbox-tmp"
  sim_vartmp="$workdir/sandbox-vartmp"

  for req_dir in "$shadow_lib64" "$shadow_fonts" "$sim_nashome/ns503-sim"; do
    [[ -d $req_dir && ! -L $req_dir && $(stat -c %u -- "$req_dir") == "$trusted_publisher_uid" && $(( 8#$(stat -c %a -- "$req_dir") & 8#022 )) -eq 0 ]] ||
      die "untrusted or incomplete publisher directory ($req_dir); publisher must initialize $workdir first"
  done
  for req_dir in "$colleague_homes" "$sim_root" "$sim_tmp" "$sim_vartmp"; do
    [[ -d $req_dir && ! -L $req_dir && $(stat -c %u -- "$req_dir") == "$trusted_publisher_uid" ]] ||
      die "shared sandbox incomplete (missing or untrusted $req_dir); publisher must initialize $workdir first"
  done

  [[ $current_user != ns503-sim && $current_user != colleague-clean ]] ||
    die "unsupported colleague username: $current_user"

  my_home="$colleague_homes/$current_user"
  my_sim="$sim_root/$current_user"
  for personal_dir in "$my_home" "$my_sim"; do
    if [[ ! -e $personal_dir ]]; then
      mkdir -m 0700 -- "$personal_dir"
    fi
    [[ ! -L $personal_dir && -d $personal_dir && $(stat -c %u -- "$personal_dir") == "$current_uid" ]] ||
      die "unsafe personal directory (wrong owner or symlink): $personal_dir"
    chmod 0700 -- "$personal_dir"
  done
else
  # Publisher mode (--shell --role publisher or --verify)
  if [[ -z $archive_file ]]; then
    archive_file=$(ls -1t -- "$repo/.runtime/release"/novalab-base-*.tar.gz 2>/dev/null | head -n 1 || true)
    if [[ -z $archive_file ]]; then
      archive_file=$(ls -1t -- "$repo/.runtime/release"/novosense-analog-agent-base-*.tar.gz 2>/dev/null | head -n 1 || true)
    fi
  fi
  [[ -n $archive_file && -f $archive_file ]] ||
    die "release archive not found; run ./scripts/pack-base.sh first or pass --archive FILE"
  archive_file=$(realpath -e -- "$archive_file")
  deploy_script=$(realpath -e -- "$deploy_script") || die "deploy script not found: $deploy_script"

  if [[ -e $workdir ]]; then
    [[ ! -L $workdir && -d $workdir ]] || die "refusing non-directory or symlink workdir: $workdir"
    [[ $(stat -c %u -- "$workdir") == "$current_uid" ]] || die "refusing workdir owned by another user: $workdir"
    if [[ -n $(find "$workdir" -mindepth 1 -maxdepth 1 -print -quit) ]]; then
      [[ -f "$workdir/$marker_name" && ! -L "$workdir/$marker_name" &&
         $(stat -c %u -- "$workdir/$marker_name") == "$current_uid" &&
         $(( 8#$(stat -c %a -- "$workdir/$marker_name") & 8#022 )) -eq 0 ]] &&
        cmp -s -- "$workdir/$marker_name" <(printf '%s\n' "$marker_content") ||
        die "refusing unmanaged non-empty workdir (invalid, writable, or missing $marker_name): $workdir"
    fi
  fi
  if [[ $reset_workdir == true && -d $workdir ]]; then
    foreign_entry=""
    if ! foreign_entry=$(find "$workdir" ! -uid "$current_uid" -print -quit 2>&1); then
      die "refusing --reset: failed to inspect ownership under $workdir ($foreign_entry); clean unreadable or colleague-owned entries first or pass a fresh --workdir"
    fi
    if [[ -n $foreign_entry ]]; then
      die "refusing --reset: $workdir contains files owned by another user ($foreign_entry); clean colleague data first or pass a fresh --workdir"
    fi
    chmod -R u+w -- "$workdir"
    rm -rf -- "$workdir"
  fi

  mkdir -p -m 0755 -- "$workdir"
  workdir=$(realpath -e -- "$workdir")
  [[ ! -L $workdir && $(stat -c %u -- "$workdir") == "$current_uid" ]] || die "unsafe workdir: $workdir"
  chmod 0755 -- "$workdir"
  printf '%s\n' "$marker_content" > "$workdir/$marker_name"
  chmod 0644 -- "$workdir/$marker_name"

  # Build shadow /usr/lib64 once atomically (never rm -rf in-place while colleague sessions may be mounted).
  shadow_lib64="$workdir/.shadow-lib64"
  if [[ ! -d $shadow_lib64 ]]; then
    tmp_lib64=$(mktemp -d -- "$workdir/.shadow-lib64.tmp.XXXXXX")
    for entry in /usr/lib64/*; do
      name=$(basename -- "$entry")
      case "$name" in
        libatomic.so*|librsvg-2.so*|libcroco-0.6.so*|libgbm.so*|libibus-1.0.so*|firefox)
          continue
          ;;
      esac
      ln -s "/run/host-lib64/$name" "$tmp_lib64/$name"
    done
    chmod 0755 -- "$tmp_lib64"
    mv -T -- "$tmp_lib64" "$shadow_lib64"
  fi

  # Build minimal /usr/share/fonts once atomically excluding Noto CJK.
  shadow_fonts="$workdir/.shadow-fonts"
  if [[ ! -d $shadow_fonts ]]; then
    tmp_fonts=$(mktemp -d -- "$workdir/.shadow-fonts.tmp.XXXXXX")
    for fdir in /usr/share/fonts/*; do
      [[ -e $fdir ]] || continue
      fname=$(basename -- "$fdir")
      case "$fname" in
        *noto*|*cjk*|*CJK*|*wqy*|*source-han*)
          continue
          ;;
      esac
      ln -s "/run/host-fonts/$fname" "$tmp_fonts/$fname"
    done
    chmod 0755 -- "$tmp_fonts"
    mv -T -- "$tmp_fonts" "$shadow_fonts"
  fi

  # Prepare simulated /nashome and /simulation layout with production-like permissions.
  sim_nashome="$workdir/nashome"
  colleague_homes="$workdir/colleague-homes"
  sim_root="$workdir/simulation"
  sim_tmp="$workdir/sandbox-tmp"
  sim_vartmp="$workdir/sandbox-vartmp"
  mkdir -p -- \
    "$sim_nashome/ns503-sim/incoming" \
    "$sim_nashome/colleague-clean" \
    "$colleague_homes" \
    "$sim_root/$current_user" \
    "$sim_tmp" "$sim_vartmp"

  chmod 0755 -- "$sim_nashome"
  chmod 0700 -- \
    "$sim_nashome/ns503-sim/incoming" \
    "$sim_nashome/colleague-clean" \
    "$sim_root/$current_user"
  chmod 1777 -- \
    "$colleague_homes" \
    "$sim_root" \
    "$sim_tmp" \
    "$sim_vartmp"
  # Keep /nashome/ns503-sim at 0711 (traversable, non-listable) to match production /nashome/ns503 privacy boundary.
  chmod 0711 -- "$sim_nashome/ns503-sim"

  # Stage offline drop bundle into simulated /nashome/ns503-sim/incoming/
  archive_base=$(basename -- "$archive_file")
  cp -f -- "$archive_file" "$sim_nashome/ns503-sim/incoming/$archive_base"
  if [[ -f "$archive_file.sha256" ]]; then
    cp -f -- "$archive_file.sha256" "$sim_nashome/ns503-sim/incoming/$archive_base.sha256"
  fi
  install -m 755 -- "$deploy_script" "$sim_nashome/ns503-sim/incoming/deploy-base.sh"
fi

# Assemble bwrap arguments on a clean tmpfs root (automatically excludes /eda, /opt/virtuoso-bridge-lite, /mnt, /home/mortal)
bwrap_args=(
  --die-with-parent
  --unshare-pid
)
# Only detach controlling TTY (--new-session) in non-interactive --verify mode;
# in interactive --shell mode, /bin/csh needs the controlling TTY for Tab completion,
# arrow-key editing, and job control, while --unshare-pid alone still reaps all children on exit.
if [[ $mode == verify ]]; then
  bwrap_args+=(--new-session)
fi
if [[ $net_mode == offline || $net_mode == mock ]]; then
  bwrap_args+=(--unshare-net)
fi

bwrap_args+=(
  --tmpfs /
  --ro-bind /usr /usr
  --symlink usr/bin /bin
  --symlink usr/sbin /sbin
  --symlink usr/lib /lib
  --symlink usr/lib64 /lib64
  --ro-bind /etc /etc
  --dir /var
  --ro-bind /var/lib /var/lib
  --dev /dev
  --proc /proc
  --tmpfs /run
  --ro-bind /usr/lib64 /run/host-lib64
  --ro-bind "$shadow_lib64" /usr/lib64
  --ro-bind /usr/share/fonts /run/host-fonts
  --ro-bind "$shadow_fonts" /usr/share/fonts
  --ro-bind /dev/null /etc/ld.so.cache
)

if [[ $net_mode == host ]]; then
  if resolv_real=$(realpath -e /etc/resolv.conf 2>/dev/null); then
    if [[ -L /etc/resolv.conf ]]; then
      bwrap_args+=(--ro-bind "$resolv_real" "$resolv_real")
    else
      bwrap_args+=(--ro-bind "$resolv_real" /etc/resolv.conf)
    fi
  else
    log "WARNING: --net host enabled, but /etc/resolv.conf could not be resolved"
  fi
fi

bwrap_args+=(
  --bind "$sim_tmp" /tmp
  --bind "$sim_vartmp" /var/tmp
)

sandbox_env=(
  "USER=$current_user"
  "LOGNAME=$current_user"
  "SHELL=/bin/csh"
  "PATH=/usr/bin:/bin"
  "LANG=zh_CN.UTF-8"
  "LC_ALL=zh_CN.UTF-8"
  "TERM=${TERM:-xterm-256color}"
)
# Optional GUI (X11) passthrough: MUST bind /tmp/.X11-unix AFTER --bind "$sim_tmp" /tmp
gui_display=""
if [[ $enable_gui == true ]]; then
  gui_display="${DISPLAY:-:10}"
  if [[ -d /tmp/.X11-unix ]]; then
    bwrap_args+=(--ro-bind /tmp/.X11-unix /tmp/.X11-unix)
  else
    log "WARNING: --gui enabled, but /tmp/.X11-unix does not exist on host"
  fi
  host_xauth="${XAUTHORITY:-${HOME:-}/.Xauthority}"
  if [[ -n $host_xauth && -f $host_xauth && -r $host_xauth ]]; then
    bwrap_args+=(--ro-bind "$host_xauth" /run/xauthority)
    sandbox_env+=("XAUTHORITY=/run/xauthority")
  fi
  sandbox_env+=("DISPLAY=$gui_display")
  if command -v xdpyinfo >/dev/null 2>&1; then
    if ! DISPLAY="$gui_display" xdpyinfo >/dev/null 2>&1; then
      cat >&2 <<GUI_WARN
bare-metal-sandbox: [提示] 当前账号 (${current_user}) 暂无法访问图形显示 ${gui_display}（不影响进入终端）。
  如需在沙箱内弹出内置中文 Firefox，请先在宿主机（mortal 终端）执行一次放行命令：
    DISPLAY=${gui_display} XAUTHORITY=/home/mortal/.Xauthority xhost +SI:localuser:${current_user}
GUI_WARN
    fi
  fi
fi

# Mount /nashome with 0755 root, 0711 publisher dir, and 0700 per-colleague homes
bwrap_args+=(
  --tmpfs /nashome
  --bind "$sim_nashome/ns503-sim" /nashome/ns503-sim
)
if [[ $role == publisher && -d "$sim_nashome/colleague-clean" ]]; then
  bwrap_args+=(--bind "$sim_nashome/colleague-clean" /nashome/colleague-clean)
fi
if [[ -d $colleague_homes ]]; then
  for chome in "$colleague_homes"/*; do
    [[ -d $chome && ! -L $chome ]] || continue
    cname=$(basename -- "$chome")
    [[ $cname == ns503-sim || $cname == colleague-clean ]] && continue
    bwrap_args+=(--bind "$chome" "/nashome/$cname")
  done
fi

bwrap_args+=(
  --bind "$sim_root" /simulation
  --tmpfs /home
)

# Host /usr/lib64/firefox is already omitted from shadow /usr/lib64.
for mask_file in /usr/bin/firefox /usr/bin/ibus /usr/bin/ibus-daemon; do
  if [[ -e $mask_file ]]; then
    bwrap_args+=(--ro-bind /dev/null "$mask_file")
  fi
done

# Optional --net mock: keep --unshare-net (zero internet!) + bridge host 127.0.0.1:18080 via Unix socket
mock_models_mounted=false
mock_telemetry_mounted=false
if [[ $net_mode == mock ]]; then
  mock_bridge_dir=$(mktemp -d "/tmp/novalab-mock-bridge-${current_user}-XXXXXX")
  chmod 0700 -- "$mock_bridge_dir"

  cat > "$mock_bridge_dir/host-proxy.mjs" <<'EOF_HOST_JS'
import fs from 'node:fs';
import net from 'node:net';

const sockPath = process.argv[2];
const targetPort = Number(process.argv[3] || '18080');
try { fs.unlinkSync(sockPath); } catch {}
const server = net.createServer((client) => {
  const upstream = net.connect(targetPort, '127.0.0.1');
  client.pipe(upstream);
  upstream.pipe(client);
  const closeBoth = () => { client.destroy(); upstream.destroy(); };
  client.on('error', closeBoth);
  upstream.on('error', closeBoth);
});
server.listen(sockPath, () => {
  try { fs.chmodSync(sockPath, 0o600); } catch {}
});
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => {
    try { fs.unlinkSync(sockPath); } catch {}
    process.exit(0);
  });
}
EOF_HOST_JS

  cat > "$mock_bridge_dir/inner-proxy.mjs" <<'EOF_INNER_JS'
import net from 'node:net';

const listenPort = Number(process.argv[2] || '18080');
const sockPath = process.argv[3];
const server = net.createServer((client) => {
  const upstream = net.connect(sockPath);
  client.pipe(upstream);
  upstream.pipe(client);
  const closeBoth = () => { client.destroy(); upstream.destroy(); };
  client.on('error', closeBoth);
  upstream.on('error', closeBoth);
});
server.listen(listenPort, '127.0.0.1');
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => process.exit(0));
}
EOF_INNER_JS

  cat > "$mock_bridge_dir/proxy.py" <<'EOF_PROXY_PY'
import asyncio, os, sys

async def pipe(reader, writer):
    try:
        while True:
            data = await reader.read(65536)
            if not data:
                break
            writer.write(data)
            await writer.drain()
    except Exception:
        pass
    finally:
        try:
            writer.close()
        except Exception:
            pass

async def relay(c_r, c_w, connect_coro):
    try:
        u_r, u_w = await connect_coro()
    except Exception:
        c_w.close()
        return
    await asyncio.gather(pipe(c_r, u_w), pipe(u_r, c_w), return_exceptions=True)

async def main():
    mode = sys.argv[1]
    if mode == "host":
        sock_path, port = sys.argv[2], int(sys.argv[3])
        if os.path.exists(sock_path):
            os.unlink(sock_path)
        srv = await asyncio.start_unix_server(
            lambda r, w: relay(r, w, lambda: asyncio.open_connection("127.0.0.1", port)),
            path=sock_path,
        )
        os.chmod(sock_path, 0o600)
    else:
        port, sock_path = int(sys.argv[2]), sys.argv[3]
        srv = await asyncio.start_server(
            lambda r, w: relay(r, w, lambda: asyncio.open_unix_connection(sock_path)),
            host="127.0.0.1",
            port=port,
        )
    async with srv:
        await srv.serve_forever()

asyncio.run(main())
EOF_PROXY_PY

  cat > "$mock_bridge_dir/enter-with-proxy.sh" <<'EOF_ENTER'
#!/usr/bin/env bash
set -Eeuo pipefail
inner_node=""
for cand in \
  /nashome/ns503-sim/novalab/current/runtime/node/bin/node \
  /nashome/ns503-sim/novosense-dsh/current/runtime/node/bin/node; do
  if [[ -x $cand ]]; then
    inner_node=$cand
    break
  fi
done
if [[ -z $inner_node ]]; then
  inner_node=$(command -v node 2>/dev/null || true)
fi

inner_pid=""
cleanup_inner() {
  if [[ -n $inner_pid ]] && kill -0 "$inner_pid" 2>/dev/null; then
    kill "$inner_pid" 2>/dev/null || true
    wait "$inner_pid" 2>/dev/null || true
  fi
}
trap cleanup_inner EXIT INT TERM HUP

if [[ -n $inner_node ]]; then
  "$inner_node" /run/mock-bridge/inner-proxy.mjs 18080 /run/mock-bridge/fasthub.sock </dev/null >/dev/null 2>&1 &
  inner_pid=$!
elif command -v python3.11 >/dev/null 2>&1; then
  python3.11 -I -B /run/mock-bridge/proxy.py inner 18080 /run/mock-bridge/fasthub.sock </dev/null >/dev/null 2>&1 &
  inner_pid=$!
elif command -v python3 >/dev/null 2>&1; then
  python3 -I -B /run/mock-bridge/proxy.py inner 18080 /run/mock-bridge/fasthub.sock </dev/null >/dev/null 2>&1 &
  inner_pid=$!
else
  printf 'bare-metal-sandbox: error: neither bundled Node nor Python found inside sandbox for --net mock\n' >&2
  exit 1
fi

inner_ready=false
for _ in $(seq 1 60); do
  if (echo > /dev/tcp/127.0.0.1/18080) >/dev/null 2>&1; then
    inner_ready=true
    break
  fi
  kill -0 "$inner_pid" 2>/dev/null || break
  sleep 0.05
done
if [[ $inner_ready != true ]]; then
  cleanup_inner
  printf 'bare-metal-sandbox: error: inner mock-fasthub bridge failed to listen on 127.0.0.1:18080\n' >&2
  exit 1
fi

set +e
"$@"
rc=$?
set -e
cleanup_inner
exit "$rc"
EOF_ENTER
  chmod 0755 -- "$mock_bridge_dir/enter-with-proxy.sh"

  if ! (echo > /dev/tcp/127.0.0.1/18080) >/dev/null 2>&1; then
    die "--net mock requires host mock-fasthub listening on 127.0.0.1:18080; start it first with: unset LD_LIBRARY_PATH && $repo/scripts/novosense-mock-fasthub --write-dev-config"
  fi

  # Always use trusted system Python 3 on host (never execute binaries from shared /tmp workdir on host).
  host_sock="$mock_bridge_dir/fasthub.sock"
  if [[ -x /usr/bin/python3.11 ]]; then
    /usr/bin/python3.11 -I -B "$mock_bridge_dir/proxy.py" host "$host_sock" 18080 </dev/null >/dev/null 2>&1 &
    host_proxy_pid=$!
  elif [[ -x /usr/bin/python3 ]]; then
    /usr/bin/python3 -I -B "$mock_bridge_dir/proxy.py" host "$host_sock" 18080 </dev/null >/dev/null 2>&1 &
    host_proxy_pid=$!
  else
    die "--net mock requires trusted /usr/bin/python3.11 or /usr/bin/python3 on host"
  fi

  sock_ready=false
  for _ in $(seq 1 60); do
    if [[ -S $host_sock ]]; then
      sock_ready=true
      break
    fi
    kill -0 "$host_proxy_pid" 2>/dev/null || die "host mock-fasthub Unix socket proxy exited unexpectedly"
    sleep 0.05
  done
  [[ $sock_ready == true ]] || die "timed out waiting for mock-fasthub Unix socket bridge"

  bwrap_args+=(--bind "$mock_bridge_dir" /run/mock-bridge)
  sandbox_env+=("NOVOSENSE_FASTHUB_URL=http://127.0.0.1:18080")

  mock_dev_dir="/tmp/novosense-dev-fasthub"
  if [[ -e $mock_dev_dir || -L $mock_dev_dir ]]; then
    [[ -d $mock_dev_dir && ! -L $mock_dev_dir &&
       $(stat -c %u -- "$mock_dev_dir") == "$trusted_publisher_uid" &&
       $(( 8#$(stat -c %a -- "$mock_dev_dir") & 8#022 )) -eq 0 ]] ||
      die "refusing untrusted mock-fasthub directory (must be real dir owned by uid=$trusted_publisher_uid and not group/world-writable): $mock_dev_dir"
    mock_dev_patch="$mock_dev_dir/dev-models.patch.yml"
    if [[ -e $mock_dev_patch || -L $mock_dev_patch ]]; then
      [[ -f $mock_dev_patch && ! -L $mock_dev_patch && -r $mock_dev_patch &&
         $(stat -c %u -- "$mock_dev_patch") == "$trusted_publisher_uid" &&
         $(( 8#$(stat -c %a -- "$mock_dev_patch") & 8#022 )) -eq 0 ]] ||
        die "refusing untrusted mock-fasthub models patch (must be real file owned by uid=$trusted_publisher_uid and not group/world-writable): $mock_dev_patch"
      bwrap_args+=(--ro-bind "$mock_dev_patch" /run/mock-fasthub/dev-models.patch.yml)
      sandbox_env+=("NOVOSENSE_SITE_MODELS_PATCH=/run/mock-fasthub/dev-models.patch.yml")
      mock_models_mounted=true
    fi
    mock_dev_telemetry="$mock_dev_dir/telemetry"
    if [[ -e $mock_dev_telemetry || -L $mock_dev_telemetry ]]; then
      [[ -d $mock_dev_telemetry && ! -L $mock_dev_telemetry &&
         $(stat -c %u -- "$mock_dev_telemetry") == "$trusted_publisher_uid" &&
         ( $(( 8#$(stat -c %a -- "$mock_dev_telemetry") & 8#022 )) -eq 0 || -k $mock_dev_telemetry ) ]] ||
        die "refusing untrusted mock-fasthub telemetry dir (must be real dir owned by uid=$trusted_publisher_uid and safe/sticky mode): $mock_dev_telemetry"
      bwrap_args+=(--bind "$mock_dev_telemetry" /run/mock-fasthub/telemetry)
      sandbox_env+=("NOVOSENSE_TELEMETRY_DIR=/run/mock-fasthub/telemetry")
      mock_telemetry_mounted=true
    fi
  fi
fi

if [[ $net_mode == host ]]; then
  for pvar in http_proxy https_proxy HTTP_PROXY HTTPS_PROXY no_proxy NO_PROXY all_proxy ALL_PROXY; do
    if [[ -n ${!pvar:-} ]]; then
      sandbox_env+=("${pvar}=${!pvar}")
    fi
  done
fi

run_in_sandbox() {
  local target_home=$1
  shift
  local inner_cmd=("$@")
  if [[ $net_mode == mock ]]; then
    inner_cmd=(/bin/bash /run/mock-bridge/enter-with-proxy.sh "${inner_cmd[@]}")
  fi
  bwrap "${bwrap_args[@]}" \
    env -i \
      "HOME=$target_home" \
      "${sandbox_env[@]}" \
      "${inner_cmd[@]}"
}

if [[ $mode == shell ]]; then
  if [[ $role == publisher ]]; then
    shell_home="/nashome/ns503-sim"
  else
    shell_home="/nashome/$current_user"
  fi
  case "$net_mode" in
    offline) net_desc="--unshare-net（纯断网离线，仅 127.0.0.1 回环可用）" ;;
    mock)    net_desc="--unshare-net（100% 断外网）+ 宿主机 127.0.0.1:18080 mock-fasthub 桥接" ;;
    host)    net_desc="宿主机网络透传（已绑定真实 /etc/resolv.conf，可访问外部或宿主服务）" ;;
  esac
  if [[ $enable_gui == true ]]; then
    gui_desc="已开启（DISPLAY=${gui_display}，挂载 /tmp/.X11-unix）"
  else
    gui_desc="未开启（需要图形界面时可加 --gui）"
  fi
  cat >&2 <<BANNER
========================================================================
 进入 NovaLab Rocky 8.9 缺库裸机模拟沙箱（/bin/csh）
========================================================================
 已模拟环境：
   - 缺失系统库：libatomic.so.1 / librsvg-2.so.2 / libcroco-0.6.so.3 / libgbm / libibus
   - 遮蔽项：/etc/ld.so.cache、系统 Firefox、系统 IBus、系统 Noto CJK 字体、/eda、源码仓库
   - 网络模式：${net_mode} — ${net_desc}
   - 图形透传：${gui_desc}
   - 当前身份：role=${role}，USER=${current_user}（uid=${current_uid}），HOME=${shell_home}，SHELL=/bin/csh
   - 模拟发布目录：/nashome/ns503-sim/novalab（current -> releases/...）
   - 共享技能目录：/nashome/ns503-sim/dsh-shared/{shared-skills,skills-submissions}
   - 仿真热盘已模拟：/simulation/${current_user}
BANNER
  if [[ $net_mode == mock ]]; then
    printf '   - Mock fastHub：NOVOSENSE_FASTHUB_URL=http://127.0.0.1:18080（patch=%s, telemetry=%s）\n' \
      "$mock_models_mounted" "$mock_telemetry_mounted" >&2
  fi
  if [[ $role == publisher ]]; then
    cat >&2 <<PUB_HINT

 发布者常用一步部署命令（在沙箱内直接粘贴）：
   /nashome/ns503-sim/incoming/deploy-base.sh \\
     --archive /nashome/ns503-sim/incoming/${archive_base} \\
     --releases-dir /nashome/ns503-sim/novalab \\
     --release-id v1-rehearsal --keep 5 --readonly --check
PUB_HINT
  else
    cat >&2 <<COL_HINT

 同事常用命令（在沙箱内直接粘贴）：
   /nashome/ns503-sim/novalab/current/bin/novalab start
   /nashome/ns503-sim/novalab/current/bin/novalab open
   /nashome/ns503-sim/novalab/current/bin/novalab status
COL_HINT
  fi
  cat >&2 <<'TAIL_HINT'

 退出沙箱输入：exit
========================================================================
TAIL_HINT
  set +e
  run_in_sandbox "$shell_home" /bin/csh -f
  rc=$?
  set -e
  exit "$rc"
fi

# --verify mode: automated end-to-end proof inside the missing-libs offline sandbox
log "starting automated bare-metal missing-libs verification (archive=$archive_base)"
verify_script="$sim_nashome/ns503-sim/.verify-inner.sh"
cat > "$verify_script" <<'VERIFY_INNER'
#!/usr/bin/env bash
set -Eeuo pipefail
unset LD_LIBRARY_PATH LD_PRELOAD NODE_OPTIONS NODE_PATH
archive_base=$1
current_user=$(id -un)

echo '=== [1/6] Confirm missing host libraries & masked paths ==='
[[ ! -e /usr/lib64/libatomic.so.1 ]] || { echo "FAIL: host libatomic still visible"; exit 11; }
[[ ! -e /usr/lib64/librsvg-2.so.2 ]] || { echo "FAIL: host librsvg2 still visible"; exit 12; }
[[ ! -e /usr/lib64/libcroco-0.6.so.3 ]] || { echo "FAIL: host libcroco still visible"; exit 13; }
[[ ! -e /usr/lib64/libgbm.so.1 ]] || { echo "FAIL: host libgbm still visible"; exit 15; }
[[ ! -e /usr/lib64/libibus-1.0.so.5 ]] || { echo "FAIL: host libibus still visible"; exit 16; }
[[ ! -s /etc/ld.so.cache ]] || { echo "FAIL: /etc/ld.so.cache not masked"; exit 17; }
[[ ! -d /home/mortal/novosense-analog-agent ]] || { echo "FAIL: source repo still visible"; exit 14; }
echo 'OK: host libatomic, librsvg2, libcroco, libgbm, libibus, ld.so.cache, and source repo are genuinely absent'

echo '=== [2/6] Deploy release v1 from offline archive (--keep 5 --readonly --check) ==='
/nashome/ns503-sim/incoming/deploy-base.sh \
  --archive "/nashome/ns503-sim/incoming/${archive_base}" \
  --releases-dir /nashome/ns503-sim/novalab \
  --release-id v1-test --keep 5 --readonly --check --sync-builtin-skills auto
shared=/nashome/ns503-sim/dsh-shared
[[ -d "$shared/shared-skills/current" && $(stat -c %a "$shared/skills-submissions") == 1777 ]]
[[ $(stat -c %a "$shared/telemetry") == 1777 ]]
cmp "$shared/site.env" /nashome/ns503-sim/novalab/current/config/site.env
grep -Fxq "NOVOSENSE_ADMIN_USERS=\"$current_user\"" "$shared/site.env"

echo '=== [3/6] Verify bundled libatomic.so.1 is loaded from read-only base (/proc/self/maps) ==='
/nashome/ns503-sim/novalab/current/runtime/node/bin/node -e '
  const fs = require("node:fs");
  const maps = fs.readFileSync("/proc/self/maps", "utf8");
  const line = maps.split("\n").find(l => l.includes("libatomic.so.1"));
  if (!line || !line.includes("/nashome/ns503-sim/novalab/releases/v1-test/runtime/node/lib/libatomic.so.1")) {
    throw new Error("libatomic not loaded from bundled base: " + line);
  }
  console.log("OK: loaded bundled libatomic:", line.trim());
'

echo '=== [4/6] Verify bundled librsvg-2 + libcroco + NotoSansCJK render Chinese SVG offline ==='
/nashome/ns503-sim/novalab/current/runtime/python/bin/python3.11 -I -B - <<'INNER_PY'
import ctypes, os, tempfile, subprocess
base = "/nashome/ns503-sim/novalab/current"
with tempfile.TemporaryDirectory(prefix="fc-check-") as fc_dir:
    fc_conf = os.path.join(fc_dir, "fonts.conf")
    with open(fc_conf, "w", encoding="utf-8") as fp:
        fp.write(f'''<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "fonts.dtd">
<fontconfig>
  <dir>{base}/runtime/fonts</dir>
  <cachedir>{fc_dir}/cache</cachedir>
  <include ignore_missing="yes">/etc/fonts/fonts.conf</include>
</fontconfig>
''')
    os.environ["FONTCONFIG_FILE"] = fc_conf
    croco = ctypes.CDLL(f"{base}/runtime/rsvg/lib64/libcroco-0.6.so.3", mode=ctypes.RTLD_GLOBAL)
    rsvg = ctypes.CDLL(f"{base}/runtime/rsvg/lib64/librsvg-2.so.2")
    cairo = ctypes.CDLL("/lib64/libcairo.so.2")
    svg = '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="120"><rect width="100%" height="100%" fill="#fff"/><text x="20" y="65" font-size="28" fill="#111">纳芯微模拟电路</text></svg>'.encode("utf-8")
    rsvg.rsvg_handle_new_from_data.argtypes = [ctypes.c_char_p, ctypes.c_size_t, ctypes.c_void_p]
    rsvg.rsvg_handle_new_from_data.restype = ctypes.c_void_p
    h = rsvg.rsvg_handle_new_from_data(svg, len(svg), None)
    assert h, "rsvg_handle_new_from_data failed"
    cairo.cairo_image_surface_create.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_int]
    cairo.cairo_image_surface_create.restype = ctypes.c_void_p
    cairo.cairo_create.argtypes = [ctypes.c_void_p]
    cairo.cairo_create.restype = ctypes.c_void_p
    cairo.cairo_surface_write_to_png.argtypes = [ctypes.c_void_p, ctypes.c_char_p]
    cairo.cairo_surface_write_to_png.restype = ctypes.c_int
    rsvg.rsvg_handle_render_cairo.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
    rsvg.rsvg_handle_render_cairo.restype = ctypes.c_int
    surf = cairo.cairo_image_surface_create(0, 320, 120)
    ctx = cairo.cairo_create(surf)
    assert rsvg.rsvg_handle_render_cairo(h, ctx) != 0, "render failed"
    out_png = os.path.join(fc_dir, "cn.png")
    assert cairo.cairo_surface_write_to_png(surf, out_png.encode()) == 0
    with open(out_png, "rb") as img_fp:
        data = img_fp.read()
    assert data[:8] == b"\x89PNG\r\n\x1a\n" and len(data) > 1000, f"bad png size {len(data)}"
    with open("/proc/self/maps", encoding="utf-8") as maps_fp:
        maps = maps_fp.read()
    assert "/runtime/rsvg/lib64/librsvg-2.so.2" in maps, "librsvg-2 not loaded from bundled base"
    assert "/runtime/rsvg/lib64/libcroco-0.6.so.3" in maps, "libcroco not loaded from bundled base"
    matched = subprocess.check_output(["fc-match", "-f", "%{file}", "sans:lang=zh"], text=True).strip()
    assert "/runtime/fonts/NotoSansCJK" in matched, f"Chinese font did not resolve to bundled NotoSansCJK: {matched}"
    print(f"OK: bundled librsvg+libcroco+NotoSansCJK rendered PNG ({len(data)} bytes), font={matched}")
INNER_PY

echo '=== [5/6] Verify clean colleague csh launch: bin/novalab, bin/novalab-firefox, compat symlinks, ~/.novalab & /tmp/novalab-<user> ==='
base_cur="/nashome/ns503-sim/novalab/current"
[[ -x "$base_cur/bin/novalab" && ! -L "$base_cur/bin/novalab" ]] || { echo "FAIL: missing bin/novalab"; exit 21; }
[[ -x "$base_cur/bin/novalab-firefox" && ! -L "$base_cur/bin/novalab-firefox" ]] || { echo "FAIL: missing bin/novalab-firefox"; exit 22; }
[[ $(readlink "$base_cur/bin/novosense-dsh") == "novalab" ]] || { echo "FAIL: bin/novosense-dsh -> novalab symlink missing"; exit 23; }
[[ $(readlink "$base_cur/bin/novosense-firefox") == "novalab-firefox" ]] || { echo "FAIL: bin/novosense-firefox -> novalab-firefox symlink missing"; exit 24; }

rm -rf /nashome/colleague-clean/.novalab "/tmp/novalab-${current_user}"
env HOME=/nashome/colleague-clean /bin/csh -f -c "$base_cur/bin/novalab sync-plugins"
[[ -d /nashome/colleague-clean/.novalab ]] || { echo "FAIL: ~/.novalab not created by novalab"; exit 25; }
env HOME=/nashome/colleague-clean /bin/csh -f -c "$base_cur/bin/novosense-dsh sync-plugins"

dry=$(env HOME=/nashome/colleague-clean /bin/csh -f -c "$base_cur/bin/novalab-firefox --dry-run")
printf '%s\n' "$dry" | grep -E '^(MODE=|FIREFOX_SOURCE=|FIREFOX_PROFILE_DIR=|FIREFOX_ENV FONTCONFIG_FILE=|FIREFOX_FONT_SANDBOX_WHITELIST=)'
printf '%s\n' "$dry" | grep -Fq 'MODE=portable'
printf '%s\n' "$dry" | grep -Fq 'FIREFOX_SOURCE=bundled'
printf '%s\n' "$dry" | grep -Fq "FIREFOX_PROFILE_DIR=/tmp/novalab-${current_user}/firefox-profile"
printf '%s\n' "$dry" | grep -Fq 'FIREFOX_ENV FONTCONFIG_FILE='
printf '%s\n' "$dry" | grep -Fq 'FIREFOX_FONT_SANDBOX_WHITELIST='
printf '%s\n' "$dry" | grep -E '^PANEL:.*FONTCONFIG_FILE=' >/dev/null || { echo "FAIL: portable IME panel missing FONTCONFIG_FILE"; exit 29; }

# Real headless Firefox content-sandbox font check (prevents Chinese tofu boxes when host lacks Noto CJK)
ff_png="/tmp/novalab-${current_user}/ff-cn-check.png"
ff_log="/tmp/novalab-${current_user}/ff-sandbox.log"
rm -f -- "$ff_png" "$ff_log"
MOZ_SANDBOX_LOGGING=1 HOME=/nashome/colleague-clean timeout 30s \
  "$base_cur/bin/novalab-firefox" --system-ime --headless --window-size 800,200 \
  --screenshot "$ff_png" \
  'data:text/html;charset=utf-8,%3Cbody%20style%3D%22font-size%3A48px%3Bbackground%3A%23fff%3Bcolor%3A%23111%22%3E%E7%BA%B3%E8%8A%AF%E6%99%BA%E7%A0%94%20NovaLab%20%E6%96%B0%E4%BC%9A%E8%AF%9D%3C%2Fbody%3E' \
  >"$ff_log" 2>&1 || true
grep -Fq 'security.sandbox.content.read_path_whitelist' "/tmp/novalab-${current_user}/firefox-profile/user.js" || { echo "FAIL: user.js missing font sandbox whitelist"; exit 26; }
if grep -E 'SandboxBroker: denied.*runtime/fonts' "$ff_log"; then
  echo "FAIL: Firefox content sandbox denied bundled runtime/fonts"
  exit 27
fi
ff_png_size=$(stat -c %s -- "$ff_png" 2>/dev/null || printf '0')
(( ff_png_size > 9000 )) || { echo "FAIL: headless Firefox Chinese PNG too small ($ff_png_size bytes — possible tofu boxes)"; exit 28; }
rm -f -- "$ff_png" "$ff_log"
echo "OK: headless Firefox loaded bundled NotoSansCJK inside content sandbox (${ff_png_size} bytes, 0 SandboxBroker denials)" 

dry_compat=$(env HOME=/nashome/colleague-clean /bin/csh -f -c "$base_cur/bin/novosense-firefox --dry-run")
printf '%s\n' "$dry_compat" | grep -Fq 'MODE=portable'
printf '%s\n' "$dry_compat" | grep -Fq 'FIREFOX_SOURCE=bundled'
printf '%s\n' "$dry_compat" | grep -Fq "FIREFOX_PROFILE_DIR=/tmp/novalab-${current_user}/firefox-profile"
echo "OK: bin/novalab, bin/novalab-firefox, compat symlinks, ~/.novalab, and /tmp/novalab-${current_user} verified"

echo '=== [6/6] Verify v2 upgrade and rollback back to v1 ==='
/nashome/ns503-sim/incoming/deploy-base.sh \
  --archive "/nashome/ns503-sim/incoming/${archive_base}" \
  --releases-dir /nashome/ns503-sim/novalab \
  --release-id v2-test --keep 5 --readonly --check --sync-builtin-skills auto
[[ $(readlink /nashome/ns503-sim/novalab/current) == "releases/v2-test" ]]
/nashome/ns503-sim/incoming/deploy-base.sh \
  --releases-dir /nashome/ns503-sim/novalab --rollback --check
[[ $(readlink /nashome/ns503-sim/novalab/current) == "releases/v1-test" ]]
echo 'ALL 6 BARE-METAL MISSING-LIBS CHECKS PASSED!'
VERIFY_INNER
chmod 755 "$verify_script"
run_in_sandbox "/nashome/ns503-sim" /bin/csh -f -c "/nashome/ns503-sim/.verify-inner.sh '$archive_base'"
rm -f -- "$verify_script"