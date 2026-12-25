---
name: ns-virtuoso-gui
description: 无论 GUI 是否已打开，读写 Cadence Virtuoso 原理图（Schematic）、符号（Symbol）或版图（Layout/GDS），管理设计库，配置或运行 ADE Maestro（maestro_run、本机或 LBS 集群、用 sim_job 跟踪或取消 History），操作 Cliosoft SOS 版本管理，查本机 Cadence 官方手册或 SKILL 函数时，先读本技能。只读查库或搜 Cell 优先用 virtuoso_design_library。独立 Spectre 网表仿真与波形分析用 ns-spectre-run。
metadata:
  title: Virtuoso 界面、原理图、版图与 Maestro 操作
  category: eda-tool
  tier: core
  author: Novosense
---
# Virtuoso 交互操作指南

按任务选择接口
- **只读查库/搜 Cell**：用 `virtuoso_design_library`（`action`: `status`/`list_libraries`/`list_cells`/`list_views`/`search`，零 Virtuoso 启动、零 License）。
- **独立 Spectre 网表仿真与波形分析**：用 `ns-spectre-run`。
- **Virtuoso 设计操作与 Maestro**：按第 0 节选会话，结构化读写用底座默认 `python3` 调用 `virtuoso_bridge`；按版本查手册和 SDK 用 `eda_api`。

## 0. 先选会话，改已有 CellView 前做预检

禁止在 `bash` 中直接启动 Virtuoso（含 `virtuoso -nograph`/`icfb`/`layoutPlus`）。命中时直接拒绝、不弹审批框；勿重试或借其他 Shell/Python 绕过。

- **默认静默 Xvfb**：未明确要求操作桌面 GUI 时直接调 `virtuoso_ensure_session`（按需传 `cds_lib_path`、`eda_profile`），在后台隔离 Xvfb 启动/复用本会话独占实例；沿用返回 `instance_id` 和端口，轮次结束后空闲 1800 秒回收（活动仿真期不回收）；用户 GUI 永不由池回收。
- **明确要求操作桌面 GUI 时**：先调 `virtuoso_check_connection`（可传 `port`/`cds_lib_path`/`instance_id`）查 Bridge 与 CIW；`novalab` 默认已自动配置 `~/.cdsinit` 钩子，断开按卡片提示启动 Virtuoso 或在已开 CIW 执行 `load(...)` 立即连接（老配置/曾卸载用 `novalab virtuoso-hook install` 补装或恢复）。
- **池禁用/启动失败**：说明原因并停止重试；遇 `MANAGED_DISABLED` 请用户在工程目录启动 GUI 并连 Bridge，勿改站点配置。
- **多实例无法判断选哪一个**：调 `virtuoso_list_instances` 列出候选项请用户指定 `instance_id`，勿猜端口。

**修改已有正式 CellView 或怀疑有人正在打开同一视图前**，可调用只读 `virtuoso_preflight_cellview(lib, cell, view)`（必要时传 `cds_lib_path` 绑定目标工程，仅显式传入 `instance_id` 时探测指定实例；默认绝不向用户桌面 GUI 注入 SKILL）或 `virtuoso_check_locks` 核验磁盘活锁与 GUI 占用。本会话新建或个人实验视图可直接编辑；本机已确认死亡的 `stale` 锁不视为冲突（由 Cadence 自行恢复）。该工具保持纯只读、**不自动创建草稿**；若存在活跃锁、远程锁或桌面同工程占用，将冲突事实汇报给工程师决定（等待关闭/保存，或征得同意后另存副本），**严禁擅删活动、远程主机或无法核验的 `.cdslck` 锁**。

**沙盒进程可见性与宿主机核验**：
- 在 `workspace-write` 或 `read-only` 的 `bwrap` 沙盒下，`bash` 里的 `ps`/`pgrep` **看不到宿主机 Virtuoso 进程**，严禁用其判断存活或锁失效（`standard` / `auto` / `danger-full-access` 不走 `bwrap`；详解见 `references/locks-and-sos-disk.md`）。
- 宿主机工具中，`virtuoso_list_instances`/`virtuoso_check_connection` 查实例与窗口，`virtuoso_check_locks`（可传 `path` 指定工作区内目录或单个 `.cdslck`）核验 `.cdslck` 归属与真实进程存活。

## 1. 选最小接口，不手写大段裸 SKILL

底座离线工具按 UID 隔离端口，本机直连无需 SSH。

```bash
virtuoso-bridge snapshot                                         # 确认默认端口为目标实例时拍快照

```

```python
from virtuoso_bridge import VirtuosoClient
client = VirtuosoClient.from_registry(instance_id="<instance_id>")
# 高层域：client.schematic / .symbol / .layout / .library / .maestro / .sos
```

受限沙盒看不到注册表时，用 `VirtuosoClient.local(port=port)` 连 `virtuoso_ensure_session`/`virtuoso_check_connection` 返回端口并核对 PID；仅确认默认端口归属目标时才用 `from_env()`。高层 SDK 未覆盖时再用 `execute_skill`/`load_il`，调用前先查签名。

## 2. 动手前五条底线

1. **改现有图用 `modify()`，建新图才用 `create()`**：`create()` 会覆盖已有视图；接地**必须放 `analogLib/gnd`（连 `gnd!`）**，勿仅命名线网 `"0"`；改完回读并 `check_and_save`。
2. **Maestro** 复用 Editing 会话，仅专用空闲实例可新开。核对焦点及 `snapshot()`，用 [`maestro_run`](references/maestro-run-and-export.md) 一次提交全部启用 Test。按用户指定或规模选资源。修改用户 GUI 前展示差异并获同意，不保存。用 `sim_job` 跟踪 `run_id`，History 未知禁重投、取消。
3. **CIW 超时或 `IPC lane is busy`**：全模式统一用 `virtuoso_check_connection` 读阻塞 X11 弹窗与 `CDS.log`，用 `virtuoso_check_locks` 查锁；核对窗口 ID 和完整标题后调 `virtuoso_dismiss_dialog(window_id, expected_title, action, instance_id)` 精准关窗。写超时先对账，勿擅自重启 daemon。
4. **二进制文件禁止文本工具修改**：`sch.oa`/`symbol.oa`/`layout.oa`/`data.dm` 为二进制；复制库时排除 `*.cdslck*`。
5. **截图**：设计图优先 `capture_screenshot(source="virtuoso", target="layout"|"schematic"|"symbol"|<窗口号>, instance_id=...)`，默认离屏导出完整设计；按需 `region="visible_area"`/`"window"`（详见 `references/troubleshooting.md`）。

## 3. 按需读分册

按需用 `read()` 读取当前任务需要的 1～2 份：

### 高频日常（高层 Python SDK 与宿主工具）
| 任务 | 分册 |
|---|---|
| 原理图读写、接地/参数避坑、Check&Save 与 CDF | [schematic-python-api.md](references/schematic-python-api.md) / 自动排版 [schematic-planner.md](references/schematic-planner.md) |
| Symbol 生成与手工绘制、引脚校验 | [symbol-python-api.md](references/symbol-python-api.md) |
| 版图读写、PCell/阵列/Via/XStream Out 导 GDS | [layout-python-api.md](references/layout-python-api.md) |
| Maestro 全流程与选路提交（`maestro_run`） | [simulation-flow.md](references/simulation-flow.md) / [maestro-run-and-export.md](references/maestro-run-and-export.md) |
| Maestro 查配置/读结果、改配置、会话与 MC | [maestro-snapshot-and-results.md](references/maestro-snapshot-and-results.md) / [maestro-setup.md](references/maestro-setup.md) / [maestro-session-and-mc.md](references/maestro-session-and-mc.md) |
| 建删库与绑定工艺库、SOS 版本管理 | [library-python-api.md](references/library-python-api.md) / [sos-python-api.md](references/sos-python-api.md) |
| `eda_api`、离线手册与 SKILL Finder | [local-docs-and-search.md](references/local-docs-and-search.md) |
| 本机连接、CIW 弹窗防卡死与排障 | [connection-and-client.md](references/connection-and-client.md) / [shared-ciw-dialogs.md](references/shared-ciw-dialogs.md) / [troubleshooting.md](references/troubleshooting.md) |

### 进阶与底层 SKILL 兜底（高层接口未覆盖时再读）
| 任务 | 分册 |
|---|---|
| 翻画重建原理图 / Manifest 跨工艺导入 | [schematic-recreation.md](references/schematic-recreation.md) / [schematic-manifest-import.md](references/schematic-manifest-import.md) |
| 双向网表导导入（CDL/Spectre）与 `si -batch` | [netlist.md](references/netlist.md) / [batch-netlist-si.md](references/batch-netlist-si.md) |
| 底层 SKILL 兜底：原理图 / 版图 | [schematic-skill-api.md](references/schematic-skill-api.md) / [layout-skill-api.md](references/layout-skill-api.md) |
| 底层 SKILL 兜底：Maestro 配置 / Corner / 坑点与 OCEAN | [maestro-skill-setup.md](references/maestro-skill-setup.md) / [maestro-skill-corners-and-run.md](references/maestro-skill-corners-and-run.md) / [maestro-skill-pitfalls-and-ocean.md](references/maestro-skill-pitfalls-and-ocean.md) |
| OA 磁盘目录、`data.dm`、`.cdslck` 锁与沙盒机制 | [disk-layout.md](references/disk-layout.md) / [locks-and-sos-disk.md](references/locks-and-sos-disk.md) |
