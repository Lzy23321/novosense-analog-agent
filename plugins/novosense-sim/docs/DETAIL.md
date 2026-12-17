# Novosense 仿真与 PDK 网表引擎 (`novosense-sim`)

纯 Host 侧仿真执行与无 UI PDK 器件网表生成插件（启动零预启进程、零 License 占用）：

- **外置热盘放行**：按会话自动解析外部仿真热盘目录（`$NOVOSENSE_SIM_SCRATCH` → `/simulation/<user>/ai_sim` → `0700` `/var/tmp/novalab-<user>/sim`）并通过 `sandboxPolicy.registerWritableRoot` 放行。这里的 `<user>` 取系统用户名。外置热盘可避免沙盒 `/tmp` 跨命令清空问题。
- **`spectre_run`**：支持 `scratch`（零工作区写入）与 `experiment`（原子 `run.json` + `.active` 标记 + `retry_of`）双模式；自带基于 `spectre.out` 与 `spectre.raw` 的无输出假死看门狗、切断对话三路联动进程组强杀，以及报错/PDK 越界警告扫描。
- **`pdk_netlist_gen`**：通过按 `cds.lib` 隔离的空闲热池（默认 1 小时自动退出归还 111 License）调用无 UI `ocean -nograph` 建临时原理图壳、执行 `formInitProc` + 参数 CDF 回调 + `doneProc`、检测 PDK 尺寸钳位，再通过 `si -batch -command nl` 导出带真实 `as/ad/ps/pd` 的 Spectre 网表。

## 离线截图 `capture_screenshot`

按 `source` 选择截图来源，不需要另装截图命令。窗口和整屏截图可能包含其他应用的内容，请只截取有权查看的区域。

- `svg`：例如 `{"source":"svg","svg_path":"exports/amp.svg","width":2400}`。读取工作区或个人仿真热盘内不超过 32 MiB 的 SVG，优先使用 librsvg 和 Cairo，缺库时改用底座自带的无头 Firefox。只指定 `width` 或 `height` 时等比缩放，两者都指定时等比居中；`scale` 在此基础上缩放。`background` 默认为白色，也可用 `black`、`#RGB` 或 `#RRGGBB`。建议使用资源内嵌的 SVG。
- `virtuoso`：`target` 可取 `ciw`（默认）、`current`、`schematic`、`layout`、`maestro`、`viva` 或整数窗口号。多实例时用 `virtuoso_list_instances` 选择 `instance_id`。ViVA 或 Bridge 未找到的视图按该实例的 `DISPLAY` 和窗口标题查找。
- `window`：例如 `{"source":"window","window_title":"Analog Canvas"}`。用不区分大小写的标题子串，或用十进制、`0x` 十六进制 `window_id`。未匹配时，`titles` 列出最多 20 个可见顶层窗口标题，便于重试。
- `screen`：截取整个 X11 根窗口。`window` 与 `screen` 默认用当前 `$DISPLAY`，也可用 `display` 指定本机显示器，例如 `:0`。

截图默认以私有 PNG 文件保存到个人仿真热盘的 `screenshots/`。`output_path` 相对路径限当前工作区，绝对路径限工作区或个人仿真热盘。成功返回 `path`、`width`、`height`、`bytes` 和 `imageAttached`。支持图片输入时自动附图，设 `attach_image: false` 可只保存；纯文本模型可在切换多模态模型后用 `read_image` 查看。失败返回 `ok: false`、`code` 和 `error`。截图只用于目视检查，不能替代网表核对和仿真验证。
