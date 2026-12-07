#!/bin/bash
# 无系统 Firefox / 输入法包验收：只读搬迁底座、独立 HOME/DISPLAY、真实 Firefox。
set -euo pipefail
unset LD_LIBRARY_PATH LD_PRELOAD IBUS_ADDRESS IBUS_USE_PORTAL
umask 077
BASE_DIR=/var/tmp/novosense-analog-agent-base
INSIDE=0
fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }
pass() { printf 'PASS: %s\n' "$*"; }
while (($#)); do
  case $1 in
    --base) (($# >= 2)) || fail '--base 需要目录'; BASE_DIR=$2; shift 2 ;;
    --inside) INSIDE=1; shift ;;
    -h|--help) printf '用法：verify-portable-ime.sh [--base DIR]\n需要 bwrap、Xvfb 及内置 Firefox / 输入法的底座；按键优先用 xdotool，其次 Python ctypes + XTest。\n'; exit 0 ;;
    *) fail "未知参数：$1" ;;
  esac
done
if ((!INSIDE)); then
  for tool in bwrap Xvfb; do command -v "$tool" >/dev/null || fail "缺少验收工具 $tool（生产使用无需此工具）"; done
  BASE_DIR=$(readlink -f -- "$BASE_DIR")
  [[ -f $BASE_DIR/runtime/ime/IME_MARKER && -x $BASE_DIR/runtime/firefox/firefox && -x $BASE_DIR/bin/novosense-firefox ]] || fail "请先构建含 runtime/firefox 和 runtime/ime 的底座：$BASE_DIR"
  WORK=$(mktemp -d /var/tmp/novosense-ime-verify.XXXXXXXX)
  trap 'rm -rf -- "$WORK"' EXIT
  mkdir "$WORK/empty"
  : > "$WORK/empty-file"
  # 复制验收器到专用临时目录；沙箱内的仓库和原底座均只读。
  cp -- "$(readlink -f -- "$0")" "$WORK/verify.sh"
  SANDBOX_BASE='/tmp/novosense ime base'
  MASKS=()
  for dir in /usr/share/ibus /usr/local/lib64 /usr/local/share/rime-data /opt/rime-build /usr/lib64/firefox; do
    MASKS+=(--ro-bind "$WORK/empty" "$dir")
  done
  for file in /usr/bin/firefox /usr/bin/firefox-esr /usr/lib64/gtk-3.0/3.0.0/immodules/im-ibus.so /usr/lib64/libibus-1.0.so.5; do
    if [[ -e $file ]]; then
      real_file=$(readlink -f -- "$file")
      MASKS+=(--ro-bind "$WORK/empty-file" "$real_file")
    fi
  done
  printf '验收底座：%s\n只读搬迁路径：%s\n系统 Firefox 及 IBus/Rime 路径已用空目录和文件遮蔽。\n' "$BASE_DIR" "$SANDBOX_BASE"
  bwrap --die-with-parent --new-session --unshare-pid --unshare-ipc --unshare-net \
    --ro-bind / / --dev /dev --proc /proc --tmpfs /tmp \
    --ro-bind "$WORK" /tmp/verification --ro-bind "$BASE_DIR" "$SANDBOX_BASE" \
    "${MASKS[@]}" --setenv HOME /tmp/novosense-ime-home \
    --unsetenv DBUS_SESSION_BUS_ADDRESS --unsetenv IBUS_ADDRESS_FILE \
    --unsetenv GTK_IM_MODULE_FILE --unsetenv NOVOSENSE_IME_DIR \
    --unsetenv NOVOSENSE_FIREFOX_BIN --unsetenv NOVOSENSE_FIREFOX_PROFILE --unsetenv XAUTHORITY \
    --chdir /tmp /bin/bash /tmp/verification/verify.sh --inside --base "$SANDBOX_BASE"
  exit 0
fi
SANDBOX_BASE='/tmp/novosense ime base'
[[ $HOME == /tmp/novosense-ime-home && $BASE_DIR == "$SANDBOX_BASE" ]] || fail '内部验收只能在私有沙箱运行'
mkdir -p "$HOME" /tmp/ime-verification
TEST_DIR=/tmp/ime-verification
XVFB_PID= LAUNCH_PID=
cleanup() {
  local status=$?
  trap - EXIT INT TERM
  set +e
  if [[ -n $LAUNCH_PID ]] && kill -0 "$LAUNCH_PID" 2>/dev/null; then
    kill -TERM "$LAUNCH_PID" 2>/dev/null
    # 给启动器时间正常关闭引擎；PID namespace 在异常退出时另作兜底。
    timeout 15 tail --pid="$LAUNCH_PID" -f /dev/null >/dev/null 2>&1
    wait "$LAUNCH_PID" 2>/dev/null
  fi
  [[ -z $XVFB_PID ]] || { kill "$XVFB_PID" 2>/dev/null; wait "$XVFB_PID" 2>/dev/null; }
  if ((status)); then
    for log in "$TEST_DIR/launcher.log" "${IME_RUN_DIR:-/nonexistent}/ibus.log" "${IME_RUN_DIR:-/nonexistent}/dbus.log"; do
      [[ ! -r $log ]] || { printf '\n日志 %s\n' "$log" >&2; tail -n 50 "$log" >&2; }
    done
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
# /tmp 属于新 namespace；仍逐个找未占用显示号，不假定宿主 :99 可用。
for number in $(seq 99 119); do
  [[ ! -e /tmp/.X${number}-lock && ! -S /tmp/.X11-unix/X${number} ]] || continue
  Xvfb ":$number" -screen 0 1024x768x24 -nolisten tcp -ac > "$TEST_DIR/xvfb.log" 2>&1 &
  XVFB_PID=$!
  for attempt in $(seq 1 30); do
    [[ ! -S /tmp/.X11-unix/X${number} ]] || break
    kill -0 "$XVFB_PID" 2>/dev/null || break
    sleep 0.1
  done
  if kill -0 "$XVFB_PID" 2>/dev/null && [[ -S /tmp/.X11-unix/X${number} ]]; then export DISPLAY=:$number; break; fi
  wait "$XVFB_PID" 2>/dev/null || true; XVFB_PID=
done
[[ -n $XVFB_PID ]] || fail "Xvfb 启动失败：$(cat "$TEST_DIR/xvfb.log")"
export XDG_RUNTIME_DIR=$TEST_DIR/xdg-runtime
mkdir "$XDG_RUNTIME_DIR"
chmod 0700 "$XDG_RUNTIME_DIR"
IME_DIR=$BASE_DIR/runtime/ime
USER_KEY=$(id -un)
USER_KEY=$(printf '%s' "$USER_KEY" | LC_ALL=C tr -c 'a-zA-Z0-9_-' '_')
DISPLAY_KEY=disp-$(printf '%s' "$DISPLAY" | LC_ALL=C tr -c 'a-zA-Z0-9_-' '_')
IME_RUN_DIR=/tmp/novosense-analog-agent-$USER_KEY/ime/$DISPLAY_KEY
RIME_USER_DIR=/tmp/novosense-analog-agent-$USER_KEY/rime-user/$DISPLAY_KEY
PROFILE_DIR=$TEST_DIR/profile
mkdir "$PROFILE_DIR"
cat > "$PROFILE_DIR/user.js" <<'PREFS'
user_pref("browser.shell.checkDefaultBrowser", false);
user_pref("browser.startup.homepage_override.mstone", "ignore");
user_pref("browser.aboutwelcome.enabled", false);
user_pref("termsofuse.bypassNotification", true);
user_pref("browser.startup.page", 0);
user_pref("browser.warnOnQuit", false);
user_pref("browser.tabs.warnOnClose", false);
user_pref("datareporting.policy.dataSubmissionEnabled", false);
PREFS
cat > "$TEST_DIR/input.html" <<'HTML'
<!doctype html><meta charset="utf-8"><title>NOVOSENSE_IME_RESULT:</title>
<p>便携输入法自动验收</p>
<input id="test" autofocus style="position:absolute;left:20px;top:60px;width:800px;height:64px;font-size:30px">
<script>const i=document.getElementById('test');i.addEventListener('input',()=>document.title='NOVOSENSE_IME_RESULT:'+i.value);window.onload=()=>i.focus();</script>
HTML
"$BASE_DIR/bin/novosense-firefox" --base "$BASE_DIR" --profile "$PROFILE_DIR" "file://$TEST_DIR/input.html" > "$TEST_DIR/launcher.log" 2>&1 &
LAUNCH_PID=$!
for attempt in $(seq 1 300); do
  [[ ! -s $IME_RUN_DIR/lock/firefox.pid ]] || break
  kill -0 "$LAUNCH_PID" 2>/dev/null || fail '启动器在 Firefox 启动前退出'
  sleep 0.1
done
[[ -s $IME_RUN_DIR/lock/firefox.pid ]] || fail '30 秒内 Firefox 未启动'
read -r FIREFOX_PID < "$IME_RUN_DIR/lock/firefox.pid"
read -r IBUS_PID < "$IME_RUN_DIR/lock/ibus.pid"
read -r DBUS_PID < "$IME_RUN_DIR/lock/dbus.pid"
# PID 文件可能先于 env/exec 切换写入，等主进程完成 exec 后再核查本体。
FIREFOX_EXE=
for attempt in $(seq 1 100); do
  FIREFOX_EXE=$(readlink -f -- "/proc/$FIREFOX_PID/exe" || true)
  [[ $FIREFOX_EXE != "$SANDBOX_BASE/runtime/firefox/"* ]] || break
  kill -0 "$FIREFOX_PID" 2>/dev/null || fail 'Firefox 在浏览器本体核查前退出'
  sleep 0.1
done
[[ $FIREFOX_EXE == "$SANDBOX_BASE/runtime/firefox/"* ]] || fail "Firefox 本体未来自搬迁后的便携底座：${FIREFOX_EXE:-<unknown>}"
pass "Firefox 主进程本体来自只读搬迁底座：$FIREFOX_EXE"
private_ibus() {
  env LD_LIBRARY_PATH="$IME_DIR/lib64" IBUS_ADDRESS_FILE="$IME_RUN_DIR/bus" \
    DBUS_SESSION_BUS_ADDRESS="unix:path=$IME_RUN_DIR/dbus.sock" timeout 3 "$IME_DIR/bin/ibus" "$@"
}
ENGINES=$(private_ibus list-engine --name-only | sed '/^[[:space:]]*$/d' | sort -u)
[[ $ENGINES == rime ]] || fail "私有 IBus 注册了额外引擎：$ENGINES"
[[ $(private_ibus engine) == rime ]] || fail '默认引擎不是 rime'
pass '只读底座搬迁到含空格路径后，私有 IBus 仅注册 rime'
PANEL_ALIVE=0
for proc in /proc/[0-9]*/environ; do
  [[ -r $proc ]] || continue
  if grep -zFxq "NOVOSENSE_IME_SESSION=$IME_RUN_DIR" "$proc" 2>/dev/null; then
    pid=${proc#/proc/}; pid=${pid%%/*}
    if [[ $(readlink -f -- "/proc/$pid/exe" 2>/dev/null || true) == "$IME_DIR/bin/ibus-ui-gtk3" ]]; then
      PANEL_ALIVE=1; break
    fi
  fi
done
((PANEL_ALIVE)) || fail "候选选字框进程 ibus-ui-gtk3 未存活，请查看 $IME_RUN_DIR/panel.log"
pass '候选选字框进程 ibus-ui-gtk3 运行正常'
# Python ctypes 是 xdotool 缺席时的 X11/XTest 后备，不需要 python-xlib 或 pip。
PYTHON=$(command -v python3.11 || command -v python3 || true)
if [[ -n $PYTHON ]]; then
  cat > "$TEST_DIR/x11.py" <<'PY'
import ctypes as C
import sys, time
X = C.CDLL('libX11.so.6')
T = C.CDLL('libXtst.so.6')
P, U, I, L = C.c_void_p, C.c_ulong, C.c_int, C.c_long
X.XOpenDisplay.argtypes=[C.c_char_p]; X.XOpenDisplay.restype=P
X.XDefaultRootWindow.argtypes=[P]; X.XDefaultRootWindow.restype=U
X.XQueryTree.argtypes=[P,U,C.POINTER(U),C.POINTER(U),C.POINTER(C.POINTER(U)),C.POINTER(C.c_uint)]
X.XFetchName.argtypes=[P,U,C.POINTER(P)]
X.XFree.argtypes=[P]
X.XInternAtom.argtypes=[P,C.c_char_p,I]; X.XInternAtom.restype=U
X.XGetWindowProperty.argtypes=[P,U,U,L,L,I,U,C.POINTER(U),C.POINTER(I),C.POINTER(U),C.POINTER(U),C.POINTER(P)]
X.XStringToKeysym.argtypes=[C.c_char_p]; X.XStringToKeysym.restype=U
X.XKeysymToKeycode.argtypes=[P,U]; X.XKeysymToKeycode.restype=C.c_ubyte
X.XSetInputFocus.argtypes=[P,U,I,U]; X.XFlush.argtypes=[P]
T.XTestFakeKeyEvent.argtypes=[P,C.c_uint,I,U]
T.XTestFakeMotionEvent.argtypes=[P,I,I,I,U]
T.XTestFakeButtonEvent.argtypes=[P,C.c_uint,I,U]
d=X.XOpenDisplay(None)
if not d: raise SystemExit('无法打开 X11 display')
root=X.XDefaultRootWindow(d)
def title(w):
    kind=U(); fmt=I(); count=U(); after=U(); data=P()
    atom=X.XInternAtom(d,b'_NET_WM_NAME',0)
    X.XGetWindowProperty(d,w,atom,0,4096,0,0,C.byref(kind),C.byref(fmt),C.byref(count),C.byref(after),C.byref(data))
    if data.value:
        value=C.string_at(data,count.value).decode('utf-8','replace'); X.XFree(data)
        if value: return value
    p=P()
    if X.XFetchName(d,w,C.byref(p)) and p.value:
        value=C.string_at(p).decode('utf-8','replace'); X.XFree(p); return value
    return ''
def find(w):
    if title(w).startswith('NOVOSENSE_IME_RESULT:'): return w
    r=U(); p=U(); children=C.POINTER(U)(); count=C.c_uint()
    if X.XQueryTree(d,w,C.byref(r),C.byref(p),C.byref(children),C.byref(count)):
        ids=[children[j] for j in range(count.value)]
        if children: X.XFree(children)
        for child in ids:
            result=find(child)
            if result: return result
    return 0
def event(name, down):
    code=X.XKeysymToKeycode(d,X.XStringToKeysym(name.encode()))
    if not code: raise RuntimeError('未知按键 '+name)
    T.XTestFakeKeyEvent(d,code,down,0); X.XFlush(d)
def key(names):
    keys=names.split('+')
    for k in keys: event(k,1)
    for k in reversed(keys): event(k,0)
    time.sleep(.15)
action=sys.argv[1]
if action == 'probe':
    # 提前验证 XTest 扩展存在，缺席时明确降级为最小验证。
    a=I(); b=I(); c=I(); e=I()
    T.XTestQueryExtension.argtypes=[P,C.POINTER(I),C.POINTER(I),C.POINTER(I),C.POINTER(I)]
    if not T.XTestQueryExtension(d,C.byref(a),C.byref(b),C.byref(c),C.byref(e)): raise SystemExit(1)
elif action == 'find': print(find(root))
elif action == 'title': print(title(int(sys.argv[2])))
elif action == 'focus':
    X.XSetInputFocus(d,int(sys.argv[2]),2,0)
    X.XFlush(d)
elif action == 'type':
    for char in sys.argv[2]: key(char)
elif action == 'key': key(sys.argv[2])
PY
fi
KEY_DRIVER=none
if command -v xdotool >/dev/null; then KEY_DRIVER=xdotool
elif [[ -n $PYTHON ]] && "$PYTHON" "$TEST_DIR/x11.py" probe 2>/dev/null; then KEY_DRIVER=python-xtest; fi
window_find() {
  if [[ $KEY_DRIVER == xdotool ]]; then xdotool search --name '^NOVOSENSE_IME_RESULT:' 2>/dev/null | head -n 1
  else "$PYTHON" "$TEST_DIR/x11.py" find; fi
}
window_title() {
  if [[ $KEY_DRIVER == xdotool ]]; then xdotool getwindowname "$WINDOW"
  else "$PYTHON" "$TEST_DIR/x11.py" title "$WINDOW"; fi
}
key() {
  if [[ $KEY_DRIVER == xdotool ]]; then xdotool key --clearmodifiers "$1"
  else "$PYTHON" "$TEST_DIR/x11.py" key "${1//ctrl/Control_L}"; fi
}
type_text() {
  if [[ $KEY_DRIVER == xdotool ]]; then xdotool type --clearmodifiers --delay 100 "$1"
  else "$PYTHON" "$TEST_DIR/x11.py" type "$1"; fi
}
if [[ $KEY_DRIVER != none ]]; then
  WINDOW=
  for attempt in $(seq 1 150); do
    WINDOW=$(window_find || true)
    [[ -z $WINDOW || $WINDOW == 0 ]] || break
    kill -0 "$LAUNCH_PID" 2>/dev/null || fail 'Firefox 提前退出'
    sleep 0.1
  done
  [[ -n $WINDOW && $WINDOW != 0 ]] || fail '未找到测试页窗口'
  if [[ $KEY_DRIVER == xdotool ]]; then
    xdotool windowfocus --sync "$WINDOW"
    # 页面 autofocus 已定位输入框，只给顶层窗口焦点，不猜工具栏高度。
    xdotool key --clearmodifiers Escape
  else "$PYTHON" "$TEST_DIR/x11.py" focus "$WINDOW"; fi
  sleep 0.5
else
  printf 'SKIP: 无 xdotool / Python XTest，只做最小验证（引擎、库来源与退出清理）；未验证中文按键。\n'
fi
# 递归读取 Firefox 子进程，不能把 IBus 自己的库当成 Firefox 证据。
firefox_tree() {
  local pid=$1 child
  [[ -d /proc/$pid ]] || return 0
  printf '%s\n' "$pid"
  if [[ -r /proc/$pid/task/$pid/children ]]; then
    for child in $(cat "/proc/$pid/task/$pid/children"); do firefox_tree "$child"; done
  fi
}
MAPS=$TEST_DIR/firefox-ime.maps
for attempt in $(seq 1 100); do
  : > "$MAPS"
  while read -r pid; do
    [[ ! -r /proc/$pid/maps ]] || grep -E '/(im-ibus\.so|libibus-1\.0\.so)' "/proc/$pid/maps" >> "$MAPS" || true
  done < <(firefox_tree "$FIREFOX_PID")
  if grep -q '/im-ibus.so' "$MAPS" && grep -q '/libibus-1.0.so' "$MAPS"; then break; fi
  sleep 0.1
done
grep -q '/im-ibus.so' "$MAPS" || fail 'Firefox maps 中未加载 im-ibus.so'
grep -q '/libibus-1.0.so' "$MAPS" || fail 'Firefox maps 中未加载 libibus-1.0.so.5'
while IFS= read -r mapping; do
  case $mapping in
    *"$IME_DIR/immodules/im-ibus.so"*|*"$IME_DIR/lib64/libibus-1.0.so"*) ;;
    *) fail "Firefox 加载了便携底座外的输入法库：$mapping" ;;
  esac
done < "$MAPS"
pass 'Firefox 实际 maps 中 im-ibus.so / libibus 全部来自搬迁后的便携底座'
if [[ $KEY_DRIVER != none ]]; then
  type_text nihao; sleep 0.5; key 1; sleep 0.5
  FIRST=$(window_title)
  [[ $FIRST == *'NOVOSENSE_IME_RESULT:你好'* ]] || fail "中文 nihao + 1 未上屏：$FIRST"
  key Shift_L; type_text abc; sleep 0.3
  SECOND=$(window_title)
  [[ $SECOND == *'NOVOSENSE_IME_RESULT:你好abc'* ]] || fail "左 Shift 英文输入失败：$SECOND"
  key 'Control_L+Alt_L+space'; type_text nihao; sleep 0.5; key 1; sleep 0.5
  RESULT=$(window_title)
  [[ $RESULT == *'NOVOSENSE_IME_RESULT:你好abc你好'* ]] || fail "Ctrl+Alt+Space 切回中文失败：$RESULT"
  pass "真实按键输入 你好abc你好（$KEY_DRIVER）"
  key 'Control_L+q'
else
  kill -TERM "$FIREFOX_PID"
fi
for attempt in $(seq 1 200); do
  kill -0 "$LAUNCH_PID" 2>/dev/null || break
  sleep 0.1
done
kill -0 "$LAUNCH_PID" 2>/dev/null && fail '关闭 Firefox 后启动器未在 20 秒内完成清理'
wait "$LAUNCH_PID" || fail '启动器以失败状态结束'
LAUNCH_PID=
for pid in "$IBUS_PID" "$DBUS_PID"; do
  [[ ! -d /proc/$pid ]] || fail "私有进程尚未退出：$pid"
done
for proc in /proc/[0-9]*/environ; do
  [[ ! -r $proc ]] || ! grep -zFxq "NOVOSENSE_IME_SESSION=$IME_RUN_DIR" "$proc" 2>/dev/null || fail "私有会话残留进程：$proc"
done
for path in bus ibus.sock dbus.sock lock; do
  [[ ! -e $IME_RUN_DIR/$path && ! -L $IME_RUN_DIR/$path ]] || fail "退出后仍有会话状态：$path"
done
# LevelDB 使用 POSIX record lock，flock 不能证明已释放；检查内核锁表。
while IFS= read -r -d '' lockfile; do
  dev=$(stat -c %d "$lockfile"); inode=$(stat -c %i "$lockfile")
  major=$(( ((dev >> 8) & 4095) | ((dev >> 32) & 4294963200) ))
  minor=$(( (dev & 255) | ((dev >> 12) & 4294967040) ))
  printf -v lockkey '%02x:%02x:%s' "$major" "$minor" "$inode"
  if awk -v k="$lockkey" '$6 == k {found=1} END {exit !found}' /proc/locks; then fail "LevelDB 仍被锁定：$lockfile"; fi
done < <(find "$RIME_USER_DIR" -name LOCK -type f -print0)
pass '关闭 Firefox 后私有 IBus/Rime/D-Bus 全部退出，LevelDB 锁释放，socket 和会话锁清理'
printf '验收通过（按键驱动：%s）。沙箱及测试 profile 随退出销毁。\n' "$KEY_DRIVER"
