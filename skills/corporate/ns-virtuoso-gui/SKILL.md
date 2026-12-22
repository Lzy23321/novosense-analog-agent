---
name: ns-virtuoso-gui
description: 无论 GUI 是否已打开，读写 Cadence Virtuoso 原理图（Schematic）、符号（Symbol）或版图（Layout/GDS），管理设计库，配置或运行 ADE Maestro，操作 Cliosoft SOS 版本管理，查本机 Cadence 官方手册或 SKILL 函数时，先读本技能。只读查库或搜 Cell 优先用 virtuoso_design_library。独立 Spectre 网表仿真与波形分析用 ns-spectre-run。
metadata:
  title: Virtuoso 界面、原理图、版图与 Maestro 操作
  category: eda-tool
  tier: core
  author: Novosense
---
# Virtuoso 交互操作指南

按任务选最小接口，减少 License 占用：
- **只读查库/搜 Cell**：用 `virtuoso_design_library`（`action`: `status`/`list_libraries`/`list_cells`/`list_views`/`search`，零 Virtuoso 启动、零 License）。
- **独立 Spectre 网表仿真与波形分析**：用 `ns-spectre-run`。
- **Virtuoso 设计操作与 Maestro**：按第 0 节选会话，结构化读写用底座默认 `python3` 调用 `virtuoso_bridge`；离线查手册/SKILL 函数无需启动会话。

## 0. 先选会话，改已有 CellView 前做预检

禁止在 `bash` 中直接启动 Virtuoso（含 `virtuoso -nograph`/`icfb`/`layoutPlus`）。命中时直接拒绝、不弹审批框；勿重试或借其他 Shell/Python 绕过。

- **默认静默 Xvfb（不碰桌面 GUI）**：未明确要求操作桌面 GUI 时直接调 `virtuoso_ensure_session`（按需传 `cds_lib_path`、`eda_profile`），在后台隔离 Xvfb 启动/复用本会话独占实例；沿用返回 `instance_id` 和端口，轮次结束后空闲 1800 秒回收（活动仿真期不回收）；用户 GUI 永不由池回收。
- **明确要求操作桌面 GUI 时**：先调 `virtuoso_check_connection`（可传 `port`/`cds_lib_path`/`instance_id`）查 Bridge 与 CIW；断开按提示恢复，或 `novalab virtuoso-hook install` 开启自动连接。
- **池禁用/启动失败**：说明原因并停止重试；遇 `MANAGED_DISABLED` 请用户在工程目录启动 GUI 并连 Bridge，勿改站点配置。
- **多实例无法区分**：调 `virtuoso_list_instances` 请用户指定 `instance_id`，勿猜端口。

**修改已有 CellView 前**必须调 `virtuoso_preflight_cellview(lib, cell, view)`（必要时传 `cds_lib_path` 绑定目标工程），失败即停，只改 `target`。默认仅核验磁盘 `.cdslck` 与只读注册表元数据，**不向用户桌面 GUI 注入 SKILL**（仅显式指定 `instance_id` 时才探测对应实例）。存在锁、同工程桌面 GUI 或状态不明时自动建草稿 `<cell>__ai_draft_*`（不含未保存内容）。**严禁擅删活动、远程主机或无法核验的 `.cdslck` 锁**，完成后向工程师报告草稿路径、验证结果与 `engineer_notice`。

**沙盒进程可见性与宿主机核验**：
- 在 **`workspace-write`**（`bwrap`：`--unshare-pid` + `--tmpfs /tmp`）和 **`read-only`**（`bwrap`：`--unshare-pid` + 只读 `/tmp`）下，`bash` 里的 `ps`/`pgrep` **看不到宿主机 Virtuoso 进程**，严禁用其判断存活或锁失效（`auto-review`/`full-access` 不走 `bwrap`；详解见 `references/locks-and-sos-disk.md`）。
- 全模式统一用宿主机工具：`virtuoso_list_instances`/`virtuoso_check_connection` 查实例与窗口，`virtuoso_check_locks`（可传 `path` 指定工作区内目录或单个 `.cdslck`）核验 `.cdslck` 归属与真实进程存活。

## 1. 选最小接口，不手写大段裸 SKILL

底座自带离线 `python3`（含 `virtuoso_bridge`）、`virtuoso-bridge` CLI 与 `ns-cadence-search`，多用户端口按 UID 隔离，本机直连无需 SSH：

```bash
virtuoso-bridge snapshot                                         # 确认默认端口为目标实例时拍快照
ns-cadence-search search "dbOpenCellViewByType" --kinds skill    # 离线查 SKILL 函数与手册
```

```python
from virtuoso_bridge import VirtuosoClient
client = VirtuosoClient.from_registry(instance_id="<instance_id>")
# 高层域：client.schematic / .symbol / .layout / .library / .maestro / .sos
```

受限沙盒看不到注册表时，用 `VirtuosoClient.local(port=port)` 连 `virtuoso_ensure_session`/`virtuoso_check_connection` 返回端口并核对 PID；仅确认默认端口归属目标时才用 `from_env()`。高层 SDK 未覆盖时再用 `execute_skill`/`load_il`，调用前先查签名。

## 2. 动手前四条底线

1. **改现有图用 `modify()`，建新图才用 `create()`**：`create()` 会覆盖已有视图；接地**必须放 `analogLib/gnd`（连 `gnd!`）**，勿仅命名线网 `"0"`；改完回读并 `check_and_save`。
2. **接手 Maestro 先 `open_gui_session()` 再 `snapshot()`**：一次看清全部 Test/DUT/变量/分析/输出/Corner，勿盲读 `active.state`。
3. **CIW 超时或 `IPC lane is busy`**：全模式统一用 `virtuoso_check_connection` 读阻塞 X11 弹窗与 `CDS.log`，用 `virtuoso_check_locks` 查锁；核对窗口 ID 和完整标题后调 `virtuoso_dismiss_dialog(window_id, expected_title, action, instance_id)` 精准关窗。写超时先对账，勿擅自重启 daemon。
4. **二进制文件禁止文本工具修改**：`sch.oa`/`symbol.oa`/`layout.oa`/`data.dm` 为二进制；复制库时排除 `*.cdslck*`。
5. **截图**：设计图优先 `capture_screenshot(source="virtuoso", target="layout"|"schematic"|"symbol"|<窗口号>, instance_id=...)`，默认离屏导出完整设计；按需 `region="visible_area"`/`"window"`（详见 `references/troubleshooting.md`）。

## 3. 按当前任务只读对应分册（不要一次全读）

按需用 `read()` 读取当前任务需要的 1～2 份：

| 任务 | 分册 |
|---|---|
| 本机连接、多用户端口、`doctor`、`Next License` 弹窗 | [connection-and-client.md](references/connection-and-client.md) |
| CIW 弹窗防卡死、请求回执与超时对账 | [shared-ciw-dialogs.md](references/shared-ciw-dialogs.md) |
| 原理图读写、接地/参数避坑、Check&Save 与 CDF 回调 | [schematic-python-api.md](references/schematic-python-api.md) |
| 自动排版画原理图（网格摆放、差分对对称布线） | [schematic-planner.md](references/schematic-planner.md) |
| 原理图底层 SKILL 与 PDK CDF 回调（兜底） | [schematic-skill-api.md](references/schematic-skill-api.md) |
| 照现有原理图翻画/重建新原理图 | [schematic-recreation.md](references/schematic-recreation.md) |
| 按 Manifest JSON 坐标导入原理图（含跨工艺移植） | [schematic-manifest-import.md](references/schematic-manifest-import.md) |
| 原理图生成 Symbol、手工绘制、引脚顺序与回读校验 | [symbol-python-api.md](references/symbol-python-api.md) |
| 版图读写、PCell/阵列/Via/层控制、XStream Out 导 GDS | [layout-python-api.md](references/layout-python-api.md) |
| 版图底层 SKILL 原语与视图缩放检查（兜底） | [layout-skill-api.md](references/layout-skill-api.md) |
| 查 Maestro 全部配置（`snapshot()`）与读结果/导波形 | [maestro-snapshot-and-results.md](references/maestro-snapshot-and-results.md) |
| 打开/关闭 Maestro（GUI vs 后台）、历史锁与 MC | [maestro-session-and-mc.md](references/maestro-session-and-mc.md) |
| 修改 Maestro 配置（Test/DUT/分析/Output/Spec/Corner） | [maestro-setup.md](references/maestro-setup.md) |
| 运行 Maestro 仿真（`run_and_wait`/异步/导出/迁移） | [maestro-run-and-export.md](references/maestro-run-and-export.md) |
| Maestro 底层 SKILL（兜底）：会话/测试/分析/变量 | [maestro-skill-setup.md](references/maestro-skill-setup.md) |
| Maestro 底层 SKILL（兜底）：Corner/运行/结果读取 | [maestro-skill-corners-and-run.md](references/maestro-skill-corners-and-run.md) |
| Maestro 底层 SKILL：阻塞坑点、Pnoise 与 OCEAN 速查 | [maestro-skill-pitfalls-and-ocean.md](references/maestro-skill-pitfalls-and-ocean.md) |
| GUI 下 Maestro 完整仿真周期（与 `ns-spectre-run` 分工） | [simulation-flow.md](references/simulation-flow.md) |
| 建库、删库、重命名、绑定工艺库、Library Manager 分类 | [library-python-api.md](references/library-python-api.md) |
| 通过 Virtuoso 双向导出/导入网表（CDL / Spectre） | [netlist.md](references/netlist.md) |
| 用 `si -batch` 批量导出整图网表 | [batch-netlist-si.md](references/batch-netlist-si.md) |
| Cliosoft SOS 签出/签入/取消签出/查锁与超时对账 | [sos-python-api.md](references/sos-python-api.md) |
| OA 目录结构、Config/Maestro 与 `data.dm` 格式 | [disk-layout.md](references/disk-layout.md) |
| `.cdslck` 锁文件、沙盒进程可见性与故障速查 | [locks-and-sos-disk.md](references/locks-and-sos-disk.md) |
| 离线 `ns-cadence-search`、Cadence 手册与 SKILL Finder | [local-docs-and-search.md](references/local-docs-and-search.md) |
| 连接失败、CIW 卡死、端口冲突与批处理报错排查 | [troubleshooting.md](references/troubleshooting.md) |
