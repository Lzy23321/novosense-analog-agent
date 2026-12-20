# 便携 Firefox ESR 与中文输入法

适用公司 Rocky Linux 8.9 x86_64（glibc 2.28、无网络、无 sudo、NFS 家目录）及开发机 Rocky 8.10。共享底座内置官方绿色简体中文版 **Firefox 153.8.0esr**（`runtime/firefox/`），以及自包含的便携 IBus、Rime、雾凇拼音和 GTK3 输入模块（`runtime/ime/`）。公司机器无需安装 Firefox 或任何中文输入法包；仍需 X11 桌面及普通 GTK/系统基础库。浏览器随包提供企业离线策略，禁用自动更新与遥测；版本升级由管理员或开发者重新构建、部署底座完成。前端默认以底座内置的 **Firefox 153.8.0esr**（锁定值见 `config/versions.lock.yaml`）为统一目标浏览器。

## 日常用法

```bash
BASE=/var/tmp/novosense-analog-agent-base
"$BASE/bin/novalab-firefox" --dsh

# 直接打开网址；底座可放在含空格的其他路径
"$BASE/bin/novalab-firefox" http://127.0.0.1:31000/

# 打印输入法模式、浏览器来源、路径、环境及命令，不创建文件或启动服务
"$BASE/bin/novalab-firefox" --dry-run --dsh

# 自定义 Firefox 或独立 profile
"$BASE/bin/novalab-firefox" --firefox /path/to/firefox --profile "$HOME/my-firefox-profile" --dsh

# 跳过底座浏览器，使用系统 Firefox（输入法仍默认使用便携版）
"$BASE/bin/novalab-firefox" --system-firefox --dsh
```

`--dsh` 读取当前用户的 `novalab url`。应先用 `novalab start` 启动个人工作台。启动器把登录地址写入本机 profile 的 `user.js`（权限 `0600`），令牌不会出现在命令行。Firefox 退出后，启动器会清理临时登录设置。

默认 profile 位于本机 `/tmp/novalab-<USER>/firefox-profile`，权限 `0700`。书签、浏览记录和登录状态保存在这台机器的临时盘，系统清理 `/tmp` 后需重新登录。此路径让 SQLite WAL 和 `.parentlock` 使用本地文件锁，避开 NFS 家目录的锁冲突。需要持久保存时，可用 `NOVOSENSE_FIREFOX_PROFILE` 指向个人的持久本地目录，或用优先级更高的 `--profile DIR` 指定。升级后默认创建新 profile；原家目录中的 profile 可用这两个选项显式选回。Firefox 使用 `--no-remote --profile`，不会把网址转交给桌面中已打开的其他 Firefox。启动器前台等待浏览器退出；关闭此专用 Firefox 后，自动停止对应的私有输入法服务。想放后台运行，可在命令末尾加 `&`。

同一用户、同一 `DISPLAY` 同时只允许一套便携 Firefox/IBus 会话。再次运行会提示已有会话，应先关闭前一个专用 Firefox。不同用户或不同显示号使用不同的本机运行目录；如需同一用户多显示号同时运行，另用 `--profile` 分配不同的 Firefox profile，避免 Firefox 自身的 profile 锁冲突。

## 模式选择与兼容

| 条件 | `--dry-run` 模式 | 行为 |
|---|---|---|
| 默认底座含 `runtime/ime/IME_MARKER` | `portable` | 启动并管理整套便携 IBus/Rime/D-Bus |
| `--ime-dir DIR` 或 `NOVOSENSE_IME_DIR` 指向含 `IME_MARKER` 的目录 | `portable` | 使用指定的便携输入法目录 |
| 显式指定仅含 `im-ibus.so` 的旧目录 | `legacy-ime-dir` | 只生成私有 GTK 缓存，沿用桌面 IBus；旧目录的私有库路径只传给 Firefox |
| `--system-ime`，或没有配置输入法且底座不含标记 | `system` | 使用已有的桌面系统 IBus，不管理其启停 |

```bash
# 显式选系统 IBus，覆盖便携目录选择
"$BASE/bin/novalab-firefox" --system-ime --dsh

# 兼容早期仅拷贝 GTK 模块的安装；这不是零系统输入法依赖的方案 A
"$BASE/bin/novalab-firefox" --ime-dir /path/to/legacy-ibus --dsh
```

浏览器选择依次为：`--firefox BIN`、环境变量 `NOVOSENSE_FIREFOX_BIN`、个人 `~/.novalab/user.env`、底座 `config/site.env`、可执行的 `<BASE>/runtime/firefox/firefox`，最后才回退系统 `firefox` / `firefox-esr`。`--system-firefox` 只跳过底座浏览器，显式路径及配置仍优先；未找到可用浏览器会明确报错。`--dry-run` 用 `FIREFOX_SOURCE=bundled`、`explicit` 或 `system` 标明实际来源；`MODE` 单独表示输入法模式。

`NOVOSENSE_IME_DIR` 同样支持环境、个人配置、站点配置的简单字符串赋值；命令行优先。脚本不会执行配置中的 shell 代码。`--system-ime` 始终覆盖输入法目录选择，与 `--system-firefox` 相互独立。

## 共享底座的组成和隔离边界

```text
<BASE>/runtime/firefox/
  firefox    官方绿色简体中文版 153.8.0esr 及配套库
  distribution/policies.json  企业离线策略：禁自动更新与遥测
<BASE>/runtime/ime/
  IME_MARKER
  bin/       ibus-daemon, ibus, ibus-ui-gtk3, ibus-engine-rime, dbus-daemon
  lib64/     私有 libibus、librime 等动态库
  immodules/ im-ibus.so
  share/
    dbus/session.conf.template
    ibus/component/rime.xml.template
    ibus/keymaps/
    ibus-rime/icons/
    glib-2.0/schemas/gschemas.compiled
    rime-data/
```

安装和日常使用不需要 sudo，不需要公司系统里的 IBus/Rime，也不改桌面 GNOME、`~/.bashrc`、Cadence 配置或共享底座。

1. 启动器首先移除继承的 `LD_LIBRARY_PATH`、`LD_PRELOAD`；便携模式还移除 `IBUS_ADDRESS`、`IBUS_USE_PORTAL`，避免连接旧桌面总线。
2. 按当前真实用户名和净化后的 `${DISPLAY:-none}` 分配 `/tmp/novalab-<USER>/ime/disp-<DISPLAY>/`。每级目录要求当前 UID 所有、不是软链、权限 `0700`；`umask 077`。原子会话锁与 `flock` 防止并发启动及陈旧锁回收竞争。
3. 从只读模板生成私有 D-Bus 配置、Rime 组件、panel/engine 包装脚本和仅注册私有 `im-ibus.so` 的 GTK 缓存。XML、GLib 引号及 shell 参数分别转义，支持底座路径中的空格。D-Bus 只使用该目录的 Unix socket。
4. 先启动私有 D-Bus，socket 就绪后启动私有 `ibus-daemon`。不传 `--replace`、`--xim`、`--single`，不替换桌面 IBus，也不为其他 X11 程序接管输入。
5. 私有 IBus 使用独立 `IBUS_ADDRESS_FILE`、`IBUS_COMPONENT_PATH`、keymaps、XDG config/cache 和内存 GSettings。引擎与 panel 的 `LD_LIBRARY_PATH` 仅指向便携 `lib64`；panel 明确指定便携 GSettings schema。
6. 最多等待约 15 秒，要求私有 `ibus engine` 返回 `rime`，并且本机用户目录中已有部署好的 `build/rime_ice.schema.yaml`，才启动 Firefox。首启部署失败时返回错误并清理服务，避免词库没就绪时按键直接变英文。
7. Firefox 只注入 `DBUS_SESSION_BUS_ADDRESS`、`IBUS_ADDRESS_FILE`、`GTK_IM_MODULE=ibus`、私有 `GTK_IM_MODULE_FILE`、`IBUS_ENABLE_SYNC_MODE=1`、`MOZ_ENABLE_WAYLAND=0` 与 `LANG`。不注入 Qt/XIM 变量，不给 Firefox 设置 `LD_LIBRARY_PATH`。`im-ibus.so` 通过自身 `$ORIGIN/../lib64` RUNPATH 找私有 libibus；缺少 RUNPATH 时会警告，应重新构建底座。
8. Firefox 主进程退出或启动器收到终止信号后，先调用私有 `ibus exit`，等待 Rime 和 IBus 释放数据库；超时后只处理带本会话标记的残留进程，再关闭私有 D-Bus，清理 bus 文件、两个 socket 和锁目录。日志与配置保留用于排错；`session.guard` 保持原 inode 防止并发锁失效。

Rime 引擎包装脚本明确设置四个运行期路径：`NOVOSENSE_RIME_SHARED_DATA_DIR`、`NOVOSENSE_RIME_USER_DATA_DIR`、`NOVOSENSE_RIME_ICON_DIR`、`NOVOSENSE_RIME_LOG_DIR`。共享词库及图标来自底座；日志写在私有运行目录。

### NFS v3、`dconf` SIGBUS 防护、代理与 VNC 配置

- **规避 `dconf` mmap `SIGBUS`**：RHEL/Rocky 8 上 GTK/GIO 在 NFS v3 家目录 `mmap` `~/.config/dconf/user` 易触发 `SIGBUS` 崩溃。`novalab-firefox` 默认设置 `GSETTINGS_BACKEND=memory`，并将 `XDG_CONFIG_HOME` / `XDG_CACHE_HOME` 重定向至本机 `/tmp/novalab-<USER>/firefox-xdg/{config,cache}`（`0700`）。仅在纯本地盘且确需 GNOME dconf 时可设 `NOVOSENSE_FIREFOX_ALLOW_DCONF=1`。
- **默认直连与托管态回退**：内网环境默认在 profile `user.js` 写入托管块 `network.proxy.type = 0` 直连本机回环与内网网关。确需沿用浏览器/系统代理时设 `NOVOSENSE_FIREFOX_USE_SYSTEM_PROXY=1`，启动器会移除自身托管块并仅清理其此前写入的 `prefs.js` 直连项，不误删用户独立配置。
- **VNC 远程桌面**：自动选用底座 Firefox 时，默认关闭平滑滚动（`general.smoothScroll=false`）并请求减少动画（`ui.prefersReducedMotion=1`），减少滚动拖影和支持 `prefers-reduced-motion` 的页面过渡。设 `NOVOSENSE_FIREFOX_VNC_OPTIMIZE=0` 后重新启动，可移除 `user.js` 的独立 VNC 托管块，并清理 `prefs.js` 中仍匹配托管值的两项。显式指定（含通过 `--firefox` 或在 `site.env`/`user.env` 中配置 `NOVOSENSE_FIREFOX_BIN`）或系统 Firefox 默认不启用，可设 `NOVOSENSE_FIREFOX_VNC_OPTIMIZE=1` 开启；`NOVOSENSE_FIREFOX_VNC_OPTIMIZE` 仅接受 `0` 或 `1`，非法取值直接报错中止（fail-closed）。
- **非便携模式保留桌面 IBus**：当显式启用 `--system-ime` 或旧模式时，因 `XDG_CONFIG_HOME` 已迁至本机 `/tmp`，启动器会先读取 `ibus address`，缺失时在原 `XDG_CONFIG_HOME/ibus/bus/` 中按当前 `DISPLAY` 号与 `/etc/machine-id` 唯一匹配（拒绝软链与多候选歧义），防止丢中文输入。

### NFS 和 LevelDB 锁

活跃词库、LevelDB、`LOCK` 均放在本机 `/tmp/novalab-<USER>/rime-user/disp-<DISPLAY>/`。不把数据库放进 NFS 家目录，避免 `LOCK: Resource temporarily unavailable`。

每个本机 Rime 用户目录首次启动时，只读复制 `~/.novalab/rime/*.custom.yaml`；不复制历史 LevelDB，不回写 NFS。此后保留本机用户目录，不覆盖已有定制。要重做导入，先关闭此会话，再备份并移走对应的本机 Rime 用户目录。`/tmp` 被系统清理或机器重启后，本机学习记录可能丢失；这里没有自动备份/恢复 NFS 数据库的机制。

## 无系统 Firefox 与输入法依赖验收

完整构建底座后，在仓库内运行：

```bash
bash scripts/verify-portable-ime.sh --base /var/tmp/novosense-analog-agent-base
```

验收机需要 `bwrap`、`Xvfb` 及普通系统基础工具，并使用底座内置的 Firefox；不要求系统安装 Firefox。这些验收工具仅用于自动验收，不是生产机新增依赖。按键优先用 `xdotool`，其次使用已有 Python 3 的 `ctypes` 调 X11/XTest，无需安装 python-xlib 或 pip 包。缺少两种按键能力时明确打印 `SKIP`，只运行最小验证，不能算真实中文按键通过。沙箱权限不足时直接失败，不回退成依赖系统 IBus 的测试。

脚本会完成以下检查：

- 用 bwrap 将整个系统与底座只读挂载，将底座搬到 `/tmp/novosense ime base`，验证配置不依赖构建时绝对路径。
- 用空只读目录/文件遮蔽 `/usr/share/ibus`、系统 GTK `im-ibus.so`、`/usr/lib64/libibus-1.0.so.5`、`/usr/local/lib64`、`/usr/local/share/rime-data`、`/opt/rime-build`，同时用空文件遮蔽 `/usr/bin/firefox`（若有 `/usr/bin/firefox-esr` 也一起遮蔽）、用空目录遮蔽 `/usr/lib64/firefox`；隔离网络、PID、IPC 和 `/tmp`，不改宿主文件。
- 新建 HOME、空白 Firefox profile 和独立 Xvfb，在本地 HTML 输入框上启动底座的 `bin/novalab-firefox`。
- 用 `readlink -f /proc/<FIREFOX_PID>/exe` 检查 Firefox 主进程本体，必须位于搬迁后的 `/tmp/novosense ime base/runtime/firefox/` 下，证明浏览器来自只读底座。
- 私有 `ibus list-engine --name-only` 必须仅有 `rime`。
- 从 Firefox 主进程及其子进程的 `/proc/<PID>/maps` 检查 `im-ibus.so` 与 libibus：两者必须实际加载，所有匹配路径必须来自搬迁后的便携底座，不能混用系统 libibus。
- 有按键能力时输入 `nihao` + `1`、左 Shift + `abc`、`Ctrl+Alt+Space` + `nihao` + `1`，读取页面标题中的实时输入值，要求依次出现 `你好`、`你好abc`、`你好abc你好`。切换键必须由交付的 Rime 配置支持；未生效会明确失败。
- 关闭 Firefox，确认私有 IBus、Rime、D-Bus 及会话标记进程均退出；检查内核 `/proc/locks` 中无 LevelDB `LOCK` 的 POSIX 锁，确认 bus、socket 与会话锁消失。不会错误地用 `flock` 代替 LevelDB 的 POSIX 锁验证。

成功输出分项 `PASS`；失败输出 `FAIL` 和相关日志。空白 HOME、profile、Xvfb、沙箱及测试临时目录在退出时一并清理。该脚本验证功能及隔离，不代替 `colleague1` / `colleague2` 的普通用户并发验收。

## 排错与桌面旧方案

先运行 `--dry-run` 确认 `FIREFOX_SOURCE=bundled`、`FIREFOX_BIN`、`MODE=portable` 和 `IME_DIR`；启动失败查看提示中的 `ibus.log`、`dbus.log` 和 `log/`。会话运行目录中的 `run-rime.sh`、`run-panel.sh` 及 `components/rime.xml` 可用于检查实际路径。

发现旧会话仍活跃时不会强行抢锁或替换 IBus。应先关闭对应专用 Firefox；若曾用 SIGKILL 杀死启动器，先确认并退出对应 PID 的残留私有服务，再重启，不要删除其他会话的 LevelDB `LOCK`。

旧式 `--system-ime` 仍受 GNOME 输入源及远程桌面热键影响：`per-window=true` 可能在窗口切换时重置为英文，Windows 远程桌面可能拦截 `Win+Space` / `Ctrl+Space`。这些属于桌面配置；便携启动器不会调用 `gsettings set` 修改桌面。便携 Rime 日常中英切换优先使用左 Shift，避免依赖宿主 Windows 的系统热键。
