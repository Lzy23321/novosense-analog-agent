#!/usr/bin/env bash
# Non-destructive acceptance: use a fresh DSH_HOME instead of deleting user data.
set -Eeuo pipefail
umask 077
unset LD_LIBRARY_PATH LD_PRELOAD NODE_OPTIONS NODE_PATH
BASE_DIR=/var/tmp/novosense-analog-agent-base
USERS_TEXT='colleague1 colleague2'
MODE=auto FIREFOX=0 KEEP=0 PHASE=all RUN_ID=
SCREENSHOTS_DIR= ESR140= LATEST_LINK= GIT_SHA=
SELF_SOURCE=${BASH_SOURCE[0]:-}
SELF=
if [[ -n $SELF_SOURCE ]]; then SELF=$(readlink -f -- "$SELF_SOURCE") || exit 3; fi
# bash -s workers receive their script on stdin, so SELF is not used there.
while (($#)); do
  case $1 in
    --base|--users|--mode|--phase|--run-id|--screenshots-dir|--firefox-esr140)
      [[ -n ${2:-} && $2 != --* ]] || { printf '错误：%s 需要参数\n' "$1" >&2; exit 2; }
      case $1 in
        --base) BASE_DIR=$2 ;; --users) USERS_TEXT=$2 ;; --mode) MODE=$2 ;;
        --phase) PHASE=$2 ;; --run-id) RUN_ID=$2 ;;
        --screenshots-dir) SCREENSHOTS_DIR=$2 ;;
        --firefox-esr140) ESR140=$2; FIREFOX=1 ;;
      esac
      shift 2 ;;
    --firefox) FIREFOX=1; shift ;;
    --keep-running) KEEP=1; shift ;;
    -h|--help)
      cat <<'HELP'
用法：accept-colleagues.sh [--base DIR] [--users "colleague1 colleague2"]
                          [--firefox] [--screenshots-dir DIR] [--firefox-esr140 BIN]
                          [--keep-running] [--mode auto|single-user]
默认自动切换至两个普通账号，并发启动后验收；结束时停止并清理。
--firefox 默认使用底座 Firefox，截图与 report.json 归档到 .runtime/verify/screenshots/<短 SHA>-<时间戳>/。
--screenshots-dir 指定本次输出目录；--firefox-esr140 改用指定的 ESR 140 可执行文件并启用界面验收。
single-user 供没有切换权限的同事本人执行，只证明该账号的单人流程。
测试使用全新的个人 acceptance 子目录，不删除已有配置。已有服务运行时会拒绝测试。
HELP
      exit 0 ;;
    *) printf '错误：未知参数 %s\n' "$1" >&2; exit 2 ;;
  esac
done
fail() { printf 'FAIL：%s\n' "$*" >&2; exit 5; }
pass() { printf 'PASS：%s\n' "$*"; }
[[ $MODE == auto || $MODE == single-user ]] || fail '--mode 应为 auto 或 single-user'
[[ -z $SCREENSHOTS_DIR || $FIREFOX == 1 ]] || fail '--screenshots-dir 需要同时启用 --firefox'
if [[ -n $ESR140 ]]; then
  ESR140=$(readlink -f -- "$ESR140") && [[ -f $ESR140 && -x $ESR140 ]] || fail '指定的 Firefox ESR 140 不可执行'
fi
[[ $PHASE == all || $PHASE == firefox || $PHASE == bind || $PHASE == overview || $PHASE == skill-submit || $PHASE == skill-verify || $PHASE == init || $PHASE == start || $PHASE == inspect || $PHASE == restart || $PHASE == stop || $PHASE == cleanup ]] || fail '无效验收阶段'
BASE_DIR=$(readlink -f -- "$BASE_DIR") || fail '底座路径不存在'
NODE="$BASE_DIR/runtime/node/bin/node"
CLI="$BASE_DIR/bin/novalab"
[[ -x $NODE && -x $CLI ]] || fail '底座缺少 Node 或 bin/novalab'
export PATH="$BASE_DIR/runtime/node/bin:$BASE_DIR/runtime/pnpm/bin:$PATH"
[[ -n $RUN_ID ]] || RUN_ID="run-$(date +%Y%m%dT%H%M%S)-$$"
[[ $RUN_ID =~ ^run-[a-zA-Z0-9-]+$ ]] || fail '无效验收标识'
USER_KEY=$(id -un) || fail '无法识别当前用户'
[[ $USER_KEY =~ ^[a-zA-Z0-9_.-]+$ ]] || fail '用户名无法安全用于临时目录'
declare -a TEST_USERS=()
read -r -a TEST_USERS <<< "$USERS_TEXT"
(("${#TEST_USERS[@]}" > 0)) || fail '账号列表为空'
for user in "${TEST_USERS[@]}"; do
  [[ $user =~ ^[a-zA-Z0-9_.-]+$ ]] || fail "无效账号：$user"
done

worker_setup() {
  TEST_ROOT="$HOME/.novalab/acceptance/$RUN_ID"
  export DSH_HOME="$TEST_ROOT/dsh"
  RUNTIME="/tmp/novalab-$USER_KEY"
  # Override inherited per-user runtime settings, never the user's env files.
  unset NOVOSENSE_DSH_PORT NOVOSENSE_DEFAULT_WORKSPACE
  export NOVOSENSE_BASE_DIR="$BASE_DIR"
  EXPECT_PORT=$((16000 + $(id -u) % 6000))
  if [[ $USER_KEY =~ ^ns([0-9]+)$ ]]; then
    EXPECT_PORT=$((16000 + 10#${BASH_REMATCH[1]} % 6000))
  fi
  export HOME="$TEST_ROOT/home"
}
worker_cli() { "$CLI" --base "$BASE_DIR" "$@" </dev/null; }
worker_status() {
  local output rc=0
  output=$(worker_cli status --json) || rc=$?
  [[ $rc == 0 || $rc == 1 ]] || fail '无法读取个人状态'
  printf '%s' "$output"
}
assert_running() {
  local status
  status=$(worker_status)
  "$NODE" - "$status" "$DSH_HOME" "$RUNTIME" "$EXPECT_PORT" <<'JS'
const fs = require('node:fs');
const [raw, home, runtime, expected] = process.argv.slice(2);
function assert(ok, text) { if (!ok) throw new Error(text); }
try {
  const s = JSON.parse(raw);
  assert(s.running && s.healthy, '进程未运行或 /favicon.svg 不是 HTTP 200');
  assert(s.port === Number(expected), '指定验收端口被其他服务占用：' + s.port);
  assert(s.dsh_home === home && s.runtime_dir === runtime, '个人路径不匹配');
  const args = fs.readFileSync('/proc/' + s.pid + '/cmdline', 'utf8').split('\0');
  assert(args.some((arg, i) => arg === '--patch' && args[i + 1] === process.env.NOVOSENSE_SITE_MODELS_PATCH),
    '服务缺少本次验收的站点模型补丁');
  for (const p of [home, runtime, runtime + '/tmp']) {
    const st = fs.lstatSync(p);
    assert(st.isDirectory() && !st.isSymbolicLink() && (st.mode & 0o777) === 0o700, '目录权限不是 0700：' + p);
    assert(st.uid === process.getuid(), '目录属于其他账号：' + p);
  }
  for (const p of [home + '/.credentials.yaml', runtime + '/dsh.log']) {
    const st = fs.lstatSync(p);
    assert(st.isFile() && (st.mode & 0o777) === 0o600, '私密文件权限不是 0600：' + p);
  }
  const policy = JSON.stringify(JSON.parse(fs.readFileSync(runtime + '/dsh-market-policy.json', 'utf8')));
  assert(!policy.includes('__OFFLINE_PLUGINS_DIR__'), '市场策略未完成路径替换');
  assert(policy.includes(process.env.NOVOSENSE_BASE_DIR + '/plugins-offline'), '市场策略不是当前底座绝对路径');
  const http = require('node:http');
  const postProbe = (hostHeader, body) => new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: s.port, path: '/novosense-design-library/api/workspace.status',
      method: 'POST', headers: { Host: hostHeader, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      timeout: 5000,
    }, res => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('probe timeout')); });
    req.end(body);
  });
  (async () => {
    const evil = await postProbe('evil.example:3080', '{}');
    assert(evil.status === 403, '设计库 API 未拦截非法 Host：HTTP ' + evil.status);
    const local = await postProbe('127.0.0.1:' + s.port, JSON.stringify({ sessionId: 'accept-probe', cwd: process.env.HOME }));
    assert(local.status === 403, '设计库 API 应拒绝未登录请求：HTTP ' + local.status);
    const parsed = JSON.parse(local.body);
    assert(typeof parsed === 'object' && parsed !== null && typeof parsed.ok === 'boolean', '设计库 API 未返回规范 JSON');
    console.log('PASS：' + s.user + ' 进程、HTTP 200、端口 ' + s.port + '、个人权限、市场路径和设计库路由守卫正常');
  })().catch(error => { console.error('FAIL：' + error.message); process.exitCode = 1; });
} catch (error) { console.error('FAIL：' + error.message); process.exitCode = 1; }
JS
}
launcher_idle() {
  local file="$RUNTIME/launcher.lock"
  [[ ! -L $file && ! -e $file ]] || { [[ ! -L $file && -f $file ]] && flock -n "$file" true; }
}
worker_init() {
  # With a different DSH_HOME, CLI status deliberately rejects an older instance.
  # Also refuse an existing PID file so that we cannot orphan a real user service.
  if [[ -e $RUNTIME/dsh.pid ]] || ! launcher_idle; then
    fail "$USER_KEY 已有服务记录或锁，请先用原 DSH_HOME 执行 stop"
  fi
  [[ ! -e $TEST_ROOT ]] || fail "验收目录已存在：$TEST_ROOT"
  mkdir -p -- "$HOME" || fail "无法创建验收目录"
  chmod 0700 -- "$TEST_ROOT"
  printf "%s\n" "$RUN_ID" > "$TEST_ROOT/.owned"
  printf '正在验收 %s，独立 DSH_HOME=%s\n' "$USER_KEY" "$DSH_HOME"
  env http_proxy=http://127.0.0.1:1 https_proxy=http://127.0.0.1:1 \
      HTTP_PROXY=http://127.0.0.1:1 HTTPS_PROXY=http://127.0.0.1:1 \
      ALL_PROXY=http://127.0.0.1:1 all_proxy=http://127.0.0.1:1 \
      NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost \
      "$CLI" --base "$BASE_DIR" init </dev/null || fail "$USER_KEY 干净离线初始化失败"
  # init checks the installed bundles and the resolved web configuration.
  [[ -f $DSH_HOME/profiles/web/package.json ]] || fail '离线 init 没有生成 web profile'
  "$NODE" - "$BASE_DIR/plugins-offline/installed-manifest.json" "$DSH_HOME/profiles/web/package.json" <<'JS'
const assert = require('node:assert/strict');
const expected = require(process.argv[2]).plugins.map(p => p.name);
assert.equal(new Set(expected).size, 12);
const bundles = require(process.argv[3]).dsh.profile.bundles;
for (const name of expected) assert.ok(bundles.includes(name), '未启用标配插件 ' + name);
JS
  pass "$USER_KEY 干净离线 init 和十二个标配离线插件的最终配置校验通过"
  worker_cli init || fail '重复 init 失败'
  pass "$USER_KEY 重复 init 可用"
}
worker_start() {
  worker_cli start --workspace "$HOME" || fail "$USER_KEY 启动失败"
  assert_running || fail "$USER_KEY 运行校验失败"
  local first second
  first=$(cat -- "$RUNTIME/dsh.pid")
  worker_cli start --workspace "$HOME" || fail '重复 start 失败'
  second=$(cat -- "$RUNTIME/dsh.pid")
  [[ $first == "$second" ]] || fail '重复 start 生成了第二个进程'
  pass "$USER_KEY 重复 start 保持同一 PID"
}
worker_stop() {
  [[ -f $TEST_ROOT/.owned ]] || return 0
  local old_pid= old_ticks= raw=
  if [[ -f $RUNTIME/dsh.pid ]]; then
    old_pid=$(cat -- "$RUNTIME/dsh.pid")
    if [[ $old_pid =~ ^[1-9][0-9]*$ && -r /proc/$old_pid/stat ]]; then
      raw=$(cat "/proc/$old_pid/stat"); raw=${raw##*) }
      read -r -a stat_fields <<< "$raw"; old_ticks=${stat_fields[19]:-}
    fi
  fi
  worker_cli stop || fail "$USER_KEY 停止失败"
  [[ ! -e $RUNTIME/dsh.pid && ! -e $RUNTIME/dsh.port ]] && launcher_idle ||
    fail "$USER_KEY 停止后仍有 PID、端口记录或锁"
  local stopped rc=0
  stopped=$(worker_cli status --json) || rc=$?
  [[ $rc == 1 && $stopped == *'"running":false'* ]] || fail '停止后 status 没有返回未运行（退出码 1）'
  if [[ -n $old_pid && -r /proc/$old_pid/stat ]]; then
    raw=$(cat "/proc/$old_pid/stat"); raw=${raw##*) }
    read -r -a stat_fields <<< "$raw"
    [[ ${stat_fields[19]:-} != "$old_ticks" ]] || fail "$USER_KEY 原进程仍残留（含僵尸进程）"
  fi
  "$NODE" - "$EXPECT_PORT" <<'JS'
const net = require('node:net');
const s = net.createServer();
s.once('error', () => { console.error('FAIL：停止后端口仍占用'); process.exitCode = 1; });
s.listen({ host: '127.0.0.1', port: Number(process.argv[2]), exclusive: true }, () => s.close());
JS
  pass "$USER_KEY stop 后没有残留进程、锁或端口占用"
}
worker_restart() {
  worker_stop
  worker_cli start --workspace "$HOME" || fail "$USER_KEY 停止后无法恢复"
  local before_pid
  before_pid=$(cat -- "$RUNTIME/dsh.pid")
  worker_cli restart --workspace "$HOME" || fail "$USER_KEY restart 失败"
  [[ $(cat -- "$RUNTIME/dsh.pid") != "$before_pid" ]] || fail 'restart 没有更换服务进程'
  assert_running || fail "$USER_KEY 重启后不可用"
  pass "$USER_KEY restart 恢复正常"
}
worker_cleanup() {
  [[ -f $TEST_ROOT/.owned ]] || return 0
  # This path is constructed locally; do not recursively touch default user data.
  [[ $(<"$TEST_ROOT/.owned") == "$RUN_ID" && $TEST_ROOT == */.novalab/acceptance/"$RUN_ID" ]] || fail '验收清理路径不安全'
  "$NODE" - "$TEST_ROOT" <<'JS'
const fs = require('node:fs');
fs.rmSync(process.argv[2], { recursive: true, force: true });
JS
}
if [[ $PHASE != all ]]; then
  worker_setup
  case $PHASE in
    firefox) "$NODE" "${ACCEPT_HELPER%/*}/firefox.mjs" "$BASE_DIR" "${ACCEPT_HELPER%/*}/firefox-$USER_KEY" "${TEST_USERS[@]}" ;;
    bind|overview) "$NODE" "$ACCEPT_HELPER" "$PHASE" "$CLI" "${TEST_USERS[@]}" ;;
    skill-submit|skill-verify) "$NODE" "${ACCEPT_HELPER%/*}/skill-hub.mjs" "$PHASE" "$CLI" "${TEST_USERS[@]}" ;;
    init) worker_init ;; start) worker_start ;; inspect) assert_running ;;
    restart) worker_restart ;; stop) worker_stop ;; cleanup) worker_cleanup ;;
  esac
  exit 0
fi

# Manifest records permissions, ownership, inode metadata and content hashes.
# It deliberately excludes atime: simply reading a base may legitimately update it.
manifest() {
  "$NODE" - "$BASE_DIR" "$1" <<'JS'
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const [base, dest] = process.argv.slice(2);
const records = [], problems = [];
function visit(rel) {
  const p = path.join(base, rel), st = fs.lstatSync(p, { bigint: true });
  const mode = Number(st.mode & 0o777n);
  const link = st.isSymbolicLink();
  if (!link) {
    if (mode & 0o222) problems.push('仍有写权限：' + p);
    if (st.isDirectory() && (mode & 0o555) !== 0o555) problems.push('目录缺少 a+rX：' + p);
    if (st.isFile() && (mode & 0o444) !== 0o444) problems.push('文件缺少 a+r：' + p);
    if ((mode & 0o111) && (mode & 0o111) !== 0o111) problems.push('可执行文件缺少 a+X：' + p);
  }
  const r = { path: rel, mode, uid: String(st.uid), gid: String(st.gid), size: String(st.size),
    mtime: String(st.mtimeNs), ctime: String(st.ctimeNs), type: link ? 'symlink' : st.isDirectory() ? 'dir' : 'file' };
  if (link) r.target = fs.readlinkSync(p);
  else if (st.isFile()) r.sha256 = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
  records.push(r);
  if (st.isDirectory()) for (const item of fs.readdirSync(p).sort()) visit(path.join(rel, item));
}
try {
  visit('.');
  if (problems.length) throw new Error(problems.slice(0, 15).join('\n'));
  fs.writeFileSync(dest, JSON.stringify(records), { mode: 0o600 });
  console.log('PASS：共享底座只读且可供同事读取，共检查 ' + records.length + ' 个路径');
} catch (error) { console.error('FAIL：' + error.message); process.exitCode = 1; }
JS
}
declare -A RUNNER=()
choose_runner() {
  local user=$1
  id "$user" >/dev/null 2>&1 || fail "账号不存在：$user"
  if [[ $user == "$USER_KEY" ]]; then RUNNER[$user]=self
  elif [[ $(id -u) == 0 ]] && command -v su >/dev/null; then RUNNER[$user]=su
  elif command -v sudo >/dev/null && sudo -n -H -u "$user" true 2>/dev/null; then RUNNER[$user]=sudo
  else
    printf '无法自动切换到 %s。请分别登录 colleague1、colleague2 后执行：\n' "$user" >&2
    printf '  bash %q --base %q --mode single-user\n' "$SELF" "$BASE_DIR" >&2
    printf '单人模式只报告本人流程；双人并发验收仍需有切换权限的账号统一执行。\n' >&2
    exit 3
  fi
}
run_as() {
  local user=$1 phase=$2 cmd
  local -a args=(--base "$REPORT_DIR/base" --users "$USERS_TEXT" --mode single-user --phase "$phase" --run-id "$RUN_ID")
  local -a clean=(env -u LD_LIBRARY_PATH -u LD_PRELOAD -u NODE_OPTIONS -u NODE_PATH -u DSH_HOME -u NOVOSENSE_BASE_DIR -u NOVOSENSE_ADMIN_USERS -u NOVOSENSE_ADMIN_GROUP
    -u NOVOSENSE_PORT -u NOVOSENSE_PORT_BASE -u NOVOSENSE_PORT_SPAN -u NOVOSENSE_DSH_PORT -u NOVOSENSE_DEFAULT_WORKSPACE -u NOVOSENSE_SITE_MODELS_PATCH)
  clean+=("NOVOSENSE_SITE_MODELS_PATCH=$REPORT_DIR/site-models.patch.yml" "NOVOSENSE_FASTHUB_URL=$MOCK_URL" "NOVOSENSE_TELEMETRY_DIR=$REPORT_DIR/telemetry" "NOVOSENSE_SHARED_SKILLS_DIR=$REPORT_DIR/shared-skills" "NOVOSENSE_SKILL_SUBMISSIONS_DIR=$REPORT_DIR/skills-submissions" "ACCEPT_HELPER=$REPORT_DIR/account.mjs")
  if [[ $phase == firefox ]]; then clean+=("NOVOSENSE_ACCEPT_ESR140=$ESR140"); fi
  case ${RUNNER[$user]} in
    self) "${clean[@]}" bash "$SELF" "${args[@]}" ;;
    sudo) sudo -n -H -u "$user" "${clean[@]}" bash -s -- "${args[@]}" < "$SELF" ;;
    su)
      printf -v cmd '%q ' "${clean[@]}" bash -s -- "${args[@]}"
      su -s /bin/bash "$user" -c "$cmd" < "$SELF" ;;
  esac
}
if [[ $MODE == single-user ]]; then
  [[ $(id -u) != 0 ]] || fail 'single-user 模式请用普通被测账号运行'
  TEST_USERS=("$USER_KEY"); USERS_TEXT=$USER_KEY
else
  (("${#TEST_USERS[@]}" == 2)) || fail '双人模式需要恰好两个账号'
  [[ ${TEST_USERS[0]} != "${TEST_USERS[1]}" ]] || fail '双人账号不能相同'
  for user in "${TEST_USERS[@]}"; do
    [[ $(id -u "$user") != 0 ]] || fail '被测账号必须是普通用户'
  done
fi
for user in "${TEST_USERS[@]}"; do choose_runner "$user"; done
if ((FIREFOX)); then
  repo=${SELF%/scripts/*}
  GIT_SHA=$(git -c safe.directory="$repo" -C "$repo" rev-parse --short HEAD 2>/dev/null) || GIT_SHA=unknown
  SCREENSHOTS_DIR=${SCREENSHOTS_DIR:-${NOVOSENSE_ACCEPT_SCREENSHOT_DIR:-}}
  if [[ -z $SCREENSHOTS_DIR ]]; then
    root="$repo/.runtime/verify/screenshots"
    SCREENSHOTS_DIR="$root/$GIT_SHA-$(date +%Y%m%dT%H%M%S-%N)"
    LATEST_LINK="$root/latest"
  fi
  SCREENSHOTS_DIR=$(realpath -m -- "$SCREENSHOTS_DIR") || fail '截图目录无效'
  [[ $SCREENSHOTS_DIR != "$BASE_DIR" && $SCREENSHOTS_DIR != "$BASE_DIR/"* ]] || fail '截图目录不能位于共享底座内'
  [[ ! -e $SCREENSHOTS_DIR/report.json ]] || fail '截图目录已有 report.json，请指定新的目录'
  (umask 022; mkdir -p -- "$SCREENSHOTS_DIR") || fail '无法创建截图归档目录'
fi
archive_firefox() {
  (umask 022; "$NODE" "${SELF%/*}/acceptance/firefox.mjs" --archive "$REPORT_DIR" "$SCREENSHOTS_DIR" "$GIT_SHA" "$1" "${TEST_USERS[@]}") || return 1
  printf 'Firefox 截图与报告：%s\n' "$SCREENSHOTS_DIR"
  if [[ -n $LATEST_LINK ]]; then ln -sfnT -- "${SCREENSHOTS_DIR##*/}" "$LATEST_LINK"; fi
}
REPORT_DIR=$(mktemp -d /tmp/novosense-acceptance.XXXXXX) || fail '无法创建验收临时目录'
declare -a STARTED_USERS=() JOBS=()
MANIFEST_READY=0 FINISHED=0 MOCK_PID= MOCK_URL=
finish() {
  local rc=$? user job changed=0
  trap - EXIT INT TERM HUP
  for job in "${JOBS[@]}"; do wait "$job" 2>/dev/null || rc=5; done
  if (( !KEEP || rc != 0 )); then
    for user in "${STARTED_USERS[@]}"; do
      run_as "$user" stop >/dev/null 2>&1 || rc=5
      run_as "$user" cleanup >/dev/null 2>&1 || rc=5
    done
  fi
  if ((MANIFEST_READY)); then
    if manifest "$REPORT_DIR/after.json" && cmp -s "$REPORT_DIR/before.json" "$REPORT_DIR/after.json"; then
      pass '验收前后共享底座清单、权限、时间戳和内容哈希零变更'
    else printf 'FAIL：共享底座发生变化，清单保留在 %s\n' "$REPORT_DIR" >&2; rc=5; changed=1; fi
  fi
  if ((FIREFOX)) && ! archive_firefox "$rc"; then
    printf 'FAIL：Firefox 证据归档失败，原始目录保留在 %s\n' "$REPORT_DIR" >&2
    rc=5; changed=1
  fi
  if ((!KEEP || rc != 0)); then
    if [[ -n $MOCK_PID ]]; then kill "$MOCK_PID" 2>/dev/null || true; wait "$MOCK_PID" 2>/dev/null || true; fi
    if ((!changed)); then
      if [[ -d $REPORT_DIR/fb-host/feedback ]]; then
        case ${RUNNER[${TEST_USERS[0]}]:-} in
          self) rm -rf -- "$REPORT_DIR/fb-host/feedback" 2>/dev/null || true ;;
          sudo) sudo -n -H -u "${TEST_USERS[0]}" rm -rf -- "$REPORT_DIR/fb-host/feedback" 2>/dev/null || true ;;
          su) su -s /bin/bash "${TEST_USERS[0]}" -c "rm -rf -- $(printf '%q' "$REPORT_DIR/fb-host/feedback")" 2>/dev/null || true ;;
        esac
      fi
      if [[ -d $REPORT_DIR/base ]]; then find "$REPORT_DIR/base" -type d -exec chmod u+w -- {} +; fi
      rm -rf -- "$REPORT_DIR"
    fi
  else
    printf '本次 mock 服务 PID %s，测试数据目录 %s\n' "$MOCK_PID" "$REPORT_DIR"
  fi
  if ((rc == 0 && FINISHED)); then
    if [[ $MODE == single-user ]]; then
      pass '单账号流程全部通过；此结果不代表双人并发隔离已通过'
    else pass '双同事离线初始化、并发隔离和重启清理全部通过'; fi
    if ((KEEP)); then
      printf '按 --keep-running 保留服务；操作时请设置 DSH_HOME=$HOME/.novalab/acceptance/%s/dsh\n' "$RUN_ID"
    fi
  else printf 'FAIL：验收未全部通过，已尝试停止本次服务并清理。\n' >&2; fi
  exit "$rc"
}
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP
chmod 0711 "$REPORT_DIR"
install -m 0644 "${SELF%/*}/acceptance/account.mjs" "$REPORT_DIR/account.mjs"
install -m 0644 "${SELF%/*}/acceptance/skill-hub.mjs" "$REPORT_DIR/skill-hub.mjs"
if ((FIREFOX)); then
  install -m 0644 "${SELF%/*}/acceptance/firefox.mjs" "$REPORT_DIR/firefox.mjs"
  for user in "${TEST_USERS[@]}"; do
    mkdir -m 0700 "$REPORT_DIR/firefox-$user"
    if [[ $user != "$USER_KEY" ]]; then
      setfacl -m "u:$user:rwx,d:u:$USER_KEY:r--" "$REPORT_DIR/firefox-$user"
    fi
  done
fi
mkdir -m 1733 "$REPORT_DIR/telemetry"
if [[ $MODE == auto ]]; then
  setfacl -m "u:${TEST_USERS[0]}:rwx,d:u:${TEST_USERS[0]}:r--" "$REPORT_DIR/telemetry"
fi
mkdir -m 0755 "$REPORT_DIR/shared-skills"
mkdir -m 1733 "$REPORT_DIR/skills-submissions"
mkdir -m 0755 "$REPORT_DIR/fb-host"
if [[ $MODE == auto ]]; then
  setfacl -m "u:${TEST_USERS[0]}:rwx,d:u:${TEST_USERS[0]}:rwx,d:u:${TEST_USERS[1]}:r-x,d:o::r-x" "$REPORT_DIR/shared-skills"
  setfacl -m "u:${TEST_USERS[0]}:rwx,d:u:${TEST_USERS[0]}:r-x" "$REPORT_DIR/skills-submissions"
  setfacl -m "u:${TEST_USERS[0]}:rwx" "$REPORT_DIR/fb-host"
  fb_setup='set -e; umask 022; mkdir -m 0755 "$1" "$1/triage"; mkdir -m 0700 "$1/inbox"; setfacl --set="u::rwx,g::rwx,o::rwx,u:$2:rwx,m::rwx" -- "$1/inbox"; setfacl -d --set="u::rwx,u:$2:r-x,g::---,o::---,m::r-x" -- "$1/inbox"; chmod 01777 -- "$1/inbox"'
  case ${RUNNER[${TEST_USERS[0]}]} in
    self) bash -c "$fb_setup" _ "$REPORT_DIR/fb-host/feedback" "${TEST_USERS[0]}" ;;
    sudo) sudo -n -H -u "${TEST_USERS[0]}" bash -c "$fb_setup" _ "$REPORT_DIR/fb-host/feedback" "${TEST_USERS[0]}" ;;
    su)
      printf -v fb_cmd 'bash -c %q _ %q %q' "$fb_setup" "$REPORT_DIR/fb-host/feedback" "${TEST_USERS[0]}"
      su -s /bin/bash "${TEST_USERS[0]}" -c "$fb_cmd" ;;
  esac
else
  chmod 0755 "$REPORT_DIR/shared-skills" "$REPORT_DIR/skills-submissions"
  mkdir -m 0755 "$REPORT_DIR/fb-host/feedback" "$REPORT_DIR/fb-host/feedback/triage"
  mkdir -m 0700 "$REPORT_DIR/fb-host/feedback/inbox"
  setfacl --set="u::rwx,g::rwx,o::rwx,u:${TEST_USERS[0]}:rwx,m::rwx" -- "$REPORT_DIR/fb-host/feedback/inbox"
  setfacl -d --set="u::rwx,u:${TEST_USERS[0]}:r-x,g::---,o::---,m::r-x" -- "$REPORT_DIR/fb-host/feedback/inbox"
  chmod 01777 -- "$REPORT_DIR/fb-host/feedback/inbox"
fi
setsid "$NODE" "$REPORT_DIR/account.mjs" mock "$REPORT_DIR/mock.port" "${TEST_USERS[@]}" </dev/null >"$REPORT_DIR/mock.log" 2>&1 &
MOCK_PID=$!
for _ in {1..100}; do [[ -s $REPORT_DIR/mock.port ]] && break; sleep 0.05; done
[[ -s $REPORT_DIR/mock.port ]] || fail '本地 mock fastHub 未就绪'
MOCK_URL="http://127.0.0.1:$(<"$REPORT_DIR/mock.port")"
# Use the production model declarations with only the gateway authority replaced.
sed "s|http://192.168.6.44:8080|$MOCK_URL|g" "$BASE_DIR/config/site-models.patch.yml.example" > "$REPORT_DIR/site-models.patch.yml"
chmod 0444 "$REPORT_DIR/site-models.patch.yml"
manifest "$REPORT_DIR/before.json" || fail '共享底座权限检查失败'
MANIFEST_READY=1
# Keep the candidate (including its production site.env) immutable. The test
# base shares its binaries and assets but has a private, read-only site policy.
test_base="$REPORT_DIR/base"
mkdir -p -- "$test_base/config" "$test_base/dsh/node_modules/.bin"
for entry in "$BASE_DIR"/* "$BASE_DIR/config"/*; do
  relative=${entry#"$BASE_DIR/"}
  case $relative in config|config/site.env|dsh) continue ;; esac
  ln -s -- "$entry" "$test_base/$relative"
done
# The DSH wrapper resolves its parent with pwd -P. Keep .bin local so the
# process command line stays under the same base that the launcher records.
ln -s -- "$BASE_DIR/dsh/node_modules/.bin/dsh" "$test_base/dsh/node_modules/.bin/dsh"
ln -s -- "$BASE_DIR/dsh/node_modules/@deepseek-ai" "$test_base/dsh/node_modules/@deepseek-ai"
printf 'NOVOSENSE_ADMIN_USERS=%s\nNOVOSENSE_ADMIN_GROUP=\nNOVOSENSE_FEEDBACK_DIR=%s\n' "${TEST_USERS[0]}" "$REPORT_DIR/fb-host/feedback" > "$test_base/config/site.env"
chmod 0444 "$test_base/config/site.env"
find "$test_base" -type d -exec chmod 0555 -- {} +
for user in "${TEST_USERS[@]}"; do
  # Register before init so an interrupted initialization is also cleaned.
  STARTED_USERS+=("$user")
  run_as "$user" init || fail "$user 初始化阶段失败"
done
for user in "${TEST_USERS[@]}"; do run_as "$user" start & JOBS+=("$!"); done
start_failed=0
for job in "${JOBS[@]}"; do wait "$job" || start_failed=1; done
((!start_failed)) || fail '并发启动阶段失败'
for user in "${TEST_USERS[@]}"; do run_as "$user" inspect || fail "$user 并发运行检查失败"; done
for user in "${TEST_USERS[@]}"; do
  if ((FIREFOX)) && [[ $user == "${TEST_USERS[0]}" ]]; then continue; fi
  run_as "$user" bind || fail "$user 绑定失败"
done
if [[ $MODE == auto ]]; then
  run_as "${TEST_USERS[1]}" skill-submit || fail "${TEST_USERS[1]} Skill 提报与越权验收失败"
else
  run_as "${TEST_USERS[0]}" skill-submit || fail "${TEST_USERS[0]} Skill 提报验收失败"
fi
if ((FIREFOX)); then
  for user in "${TEST_USERS[@]}"; do run_as "$user" firefox || fail "$user Firefox 界面验收失败"; done
fi
for user in "${TEST_USERS[@]}"; do run_as "$user" skill-verify || fail "$user Skill 发布与同步验收失败"; done
for user in "${TEST_USERS[@]}"; do run_as "$user" overview || fail "$user 总览检查失败"; done
for user in "${TEST_USERS[@]}"; do
  run_as "$user" restart || fail "$user 重启清理阶段失败"
  run_as "$user" overview || fail "$user 重启后绑定或遥测未恢复"
done
if ((!KEEP)); then
  for user in "${TEST_USERS[@]}"; do run_as "$user" stop || fail "$user 最终清理失败"; done
fi
FINISHED=1
