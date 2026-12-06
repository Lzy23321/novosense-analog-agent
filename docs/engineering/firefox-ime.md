# Firefox ESR 中文输入法隔离与远程桌面适配手册

> 面向 Rocky Linux 8.9（公司内网无 `sudo`）与本机 Rocky Linux 8.10 WSL 远程桌面环境。目标：**Firefox 可以稳定输入中文，同时绝不污染 Cadence Virtuoso / Spectre 等 EDA 工具的库路径与输入法状态。**

## 1. 本机 Rocky 8.10 桌面实测定位到的 3 个典型坑

1. **GNOME `per-window = true` + 英文源排首位**：新打开 Firefox 时，GNOME Shell 会自动将新窗口重置为 `sources[0]`（`xkb:us::eng`），导致即使终端里是中文引擎，切进 Firefox 又立刻被强制弹回英文。
2. **Windows 远程桌面（`mstsc`）截获默认热键**：Windows 简体中文环境下，`Win + Space` 与 `Ctrl + Space` 常被宿主 Windows 截走，远程 Linux 桌面根本收不到切换键。
3. **只调 `ibus engine` 绕过 GNOME Shell**：直接运行 `ibus engine rime` 不会同步更新 GNOME Shell `InputSourceManager`，窗口焦点一变就会被重置。

### 本机已落地的标准配置

- 关闭按窗重置：`gsettings set org.gnome.desktop.input-sources per-window false`
- 输入源顺序将 `('ibus', 'rime')` 置首（Rime 雾凇拼音内按 **左 Shift** 即可直接秒切中/英文，不依赖系统切换键）
- 新增不会被 Windows 远程桌面截获的切换热键：`<Control><Alt>space`（`Ctrl + Alt + Space`）与 `<Alt>grave`（`Alt + ~`）
- `~/.local/bin/ime` 已升级为通过 `org.gnome.Shell` 同步切换，不再与 GNOME Shell 打架

## 2. 公司无 `sudo` 服务器的隔离方案：`novosense-firefox`

在公司服务器上，为了避免中文输入法依赖污染 Cadence EDA 工具，且解决“终端能打中文、Firefox 不能打中文（常因缺少 GTK3 `im-ibus.so` 缓存或被 Cadence `LD_LIBRARY_PATH` 污染）”，统一使用共享底座自带的 `bin/novosense-firefox`：

```bash
BASE=/var/tmp/novosense-analog-agent-base

# 1. 系统已有 IBus（如本机 Rocky 8.10）：直接隔离启动并打开当前用户的 DSH
"$BASE/bin/novosense-firefox" --dsh &

# 2. 公司无 sudo 服务器：把私有拷贝的 IBus + im-ibus.so 目录填进 site.env 的 NOVOSENSE_IME_DIR，或命令行传入
"$BASE/bin/novosense-firefox" --ime-dir /path/to/private-ibus-bundle --dsh &
```

### `novosense-firefox` 自动完成的工作
1. 清理 Cadence 注入的 `LD_LIBRARY_PATH` / `LD_PRELOAD`；
2. 仅对本次 Firefox 进程注入 `GTK_IM_MODULE=ibus`、`XMODIFIERS=@im=ibus`、`MOZ_DISABLE_WAYLAND=1`（完全不改全局 `~/.bashrc`，零干扰 Virtuoso/Spectre）；
3. 若配置了 `NOVOSENSE_IME_DIR`，自动扫描其中的 `im-ibus.so`，在 `/tmp/novosense-analog-agent-$USER/gtk3-immodules.cache` 动态生成当前用户专属的 `GTK_IM_MODULE_FILE`，并将私有 `lib64/`、`lib/` 仅注入给 Firefox 进程；
4. 配合 `--dsh` 自动读取 `novosense-dsh url` 打开当前用户的个人 DSH 工作台。
