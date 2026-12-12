---
name: ns-virtuoso-gui
description: 操作打开中的 Cadence Virtuoso 界面、原理图（Schematic）、符号（Symbol）、版图（Layout/GDS）、设计库管理、ADE Maestro 仿真、Cliosoft SOS 签入签出、或查本机 Cadence 官方手册与 SKILL 函数时，先读本技能。常规独立电路仿真默认用 ns-spectre-run；只读查库/搜 Cell 优先用 virtuoso_design_library。
metadata:
  title: Virtuoso 界面、原理图、版图与 Maestro 操作
  category: eda-tool
  tier: core
  author: Novosense
---
# Virtuoso 交互操作指南

通过本机已打通的 `virtuoso-bridge` 操作正在运行的 Cadence Virtuoso（原理图、Symbol、版图、库管理、ADE Maestro 与 SOS）。动手前先分清三条路，避免绕远或抢占 GUI License：

- **只读查库、列 Cell、找路径**：直接调用 DSH 工具 `virtuoso_design_library`（零 Virtuoso 启动、零 License）。
- **常规电路仿真（瞬态 / DC / AC / 扫参 / 波形分析）**：优先走 `ns-spectre-run`（`pdk_netlist_gen` + `spectre_run`，无需打开 GUI，支持并行）。
- **操作正在打开的 Virtuoso**：用本技能——单步体检/查状态/看弹窗用底座自带的 `virtuoso-bridge` CLI，所有结构化设计与多步读写用底座默认 `python3` 调 `virtuoso_bridge` Python SDK。

## 0. 首次操作活 Virtuoso 前，先调一次 `virtuoso_check_connection`

只要任务要读写打开中的 Virtuoso（画原理图/Symbol/版图、库管理、ADE Maestro、SOS），**首次操作当前 Virtuoso 实例前先调用一次 DSH 工具 `virtuoso_check_connection`**（约 2 秒内完成本机隔离端口握手与 CIW `1+1` 探活）：
- **无需每步重复检查**：只要仍在操作同一实例且最近一次 GUI 操作成功，后续步骤与连续追问直接继续；仅在切换实例/端口、遇到连接中断或 CIW 超时、或用户处理故障后回复“继续”时再检查（若写操作超时且结果未知，先核对写入结果再决定是否重试）。
- **多实例**：工具按当前工作区和 `cds.lib` 自动匹配。遇到 `ambiguous`，用 `virtuoso_list_instances` 查看路径和端口，请用户确认 `instance_id`；后续检查和关窗沿用该 ID，不猜端口。
- **未连通时直接交还用户**：可让用户在终端执行一次 `novosense-dsh virtuoso-hook install`，下次启动自动连接；也可按卡片手动启动并 `load(...)`。**绝不要**去 `bash` 里私启 `virtuoso -nograph` 绕路。
- 纯离线查手册/SKILL 函数（`ns-cadence-search`、`virtuoso-bridge skill-find/skill-info`）或只读查库（`virtuoso_design_library`）不依赖 Virtuoso GUI，无需调用此检查。

## 1. 选最小的接口，绝不手写大段裸 SKILL

底座已自带离线 `python3`（含 `virtuoso_bridge`）、`virtuoso-bridge` CLI 与 `ns-cadence-search` 离线索引检索，多用户端口已按账号 UID 自动隔离（`NOVOSENSE_BRIDGE_PORT` / `RB_PORT`），本机直连无需 SSH：

```bash
# 单步体检、窗口快照、离线查 SKILL 函数与官方手册（毫秒级）
virtuoso-bridge status
virtuoso-bridge snapshot
ns-cadence-search search "dbOpenCellViewByType" --kinds skill
```

```python
# 结构化设计操作：一次脚本完成读写、循环与校验
from virtuoso_bridge import VirtuosoClient

client = VirtuosoClient.from_env()  # 单实例或旧版默认端口
# 高层域：client.schematic / client.symbol / client.layout / client.library / client.maestro / client.sos
```

宿主机可用 `VirtuosoClient.from_registry()` 自动发现，选定实例后用 `VirtuosoClient.from_registry(instance_id=instance_id)`。若沙箱看不到宿主注册表，用 `VirtuosoClient.local(port=port)` 指向检查结果中的端口，核对 PID 后再操作，不要回退到其他实例。

只有在高层 SDK 未覆盖时，才用 `client.execute_skill(...)` 或 `client.load_il(...)` 兜底；写任何 SKILL 函数前先用 `ns-cadence-search` 或本地手册核对签名，不要凭记忆编造函数名和参数顺序。

## 2. 动手前的四条高频底线

1. **改现有图用 `modify()`，建新图才用 `create()`**：`create()` 会覆盖已有视图并重置参数，绝不擅自删除已有 Cell；画原理图/测试台接地**必须放 `analogLib/gnd`（连全局 `gnd!`）**，禁止只把线网命名为 `"0"` 当地（网表器会重命名成浮空网络 `_net0`）；改完务必回读并 `check_and_save`。
2. **接手 Maestro 先 `open_gui_session()` 再 `snapshot()`**：不要手写 `cat active.state` 读大 XML 或盲猜 `maeGetTests`，用 GUI 打开并拍一次快照就能一把看清全部 Test/DUT/变量/分析/输出/Corner。
3. **遇到 CIW 卡死或 `IPC lane is busy`**：不要在沙箱 `bash` 里调 `inspect-dialogs`（沙箱看不见宿主机 PID），直接调用宿主机工具 **`virtuoso_check_connection`** 读取阻塞弹窗 `window_id`、标题和该实例的 `CDS.log` 报错上下文；看清原因后调用 **`virtuoso_dismiss_dialog(window_id, expected_title, action, instance_id)`** 精准关窗解锁 CIW，再修正根因继续执行（不要擅自重启忙碌的 daemon）。
4. **二进制文件禁止用文本工具修改**：`sch.oa`、`symbol.oa`、`layout.oa` 和 `data.dm` 均为二进制（用 `sed` 改 `data.dm` 会直接损坏属性包）；跨目录复制库时排除 `*.cdslck*`，避免带入旧锁。

## 3. 按当前任务只读对应分册（不要一次全读）

每份分册聚焦单一主题且控制在安全长度内，按需用 `read()` 读取当前任务需要的 1～2 份即可：

| 你要做什么 | 读取哪份参考分册 |
|---|---|
| 本机连接、多用户端口、`doctor` 体检、`Next License` 弹窗坑 | [connection-and-client.md](references/connection-and-client.md) |
| CIW 弹窗防卡死、请求回执与超时后如何对账恢复 | [shared-ciw-dialogs.md](references/shared-ciw-dialogs.md) |
| 原理图读写、编辑、接地/参数避坑、Check&Save 与 CDF 回调 | [schematic-python-api.md](references/schematic-python-api.md) |
| 从零自动排版画整齐原理图（自动网格摆放、差分对对称布线） | [schematic-planner.md](references/schematic-planner.md) |
| 原理图底层 SKILL 与 PDK CDF 回调（仅 Python API 未覆盖时兜底） | [schematic-skill-api.md](references/schematic-skill-api.md) |
| 照现有原理图翻画/重建新原理图 | [schematic-recreation.md](references/schematic-recreation.md) |
| 按精确坐标清单（Manifest JSON）导入原理图（含跨工艺移植） | [schematic-manifest-import.md](references/schematic-manifest-import.md) |
| 从原理图一键生成 Symbol、手工绘制、引脚顺序与回读校验 | [symbol-python-api.md](references/symbol-python-api.md) |
| 版图读写、PCell/阵列/Via/层控制、以及 XStream Out 导出 GDS | [layout-python-api.md](references/layout-python-api.md) |
| 版图底层 SKILL 原语与视图缩放检查（仅兜底） | [layout-skill-api.md](references/layout-skill-api.md) |
| **查看现有 Maestro 全部配置**（`snapshot()` 查 Test/DUT/变量/分析/输出/Corner）+ 读结果/导波形 | [maestro-snapshot-and-results.md](references/maestro-snapshot-and-results.md) |
| **打开/关闭 Maestro**（`open_gui_session` 图形窗口 vs `open_session` 后台）、历史锁与 MC | [maestro-session-and-mc.md](references/maestro-session-and-mc.md) |
| **修改 Maestro 配置**（Python API 首选：Test/DUT/分析/Output/Spec/变量/Corner 及避坑） | [maestro-setup.md](references/maestro-setup.md) |
| **运行 Maestro 仿真**（`run_and_wait`、异步作业、导出、ADE 迁移与保存） | [maestro-run-and-export.md](references/maestro-run-and-export.md) |
| Maestro 底层 SKILL（仅 Python API 未覆盖时兜底）：会话/测试/分析/变量 | [maestro-skill-setup.md](references/maestro-skill-setup.md) |
| Maestro 底层 SKILL（仅兜底）：Corner/运行/结果读取 | [maestro-skill-corners-and-run.md](references/maestro-skill-corners-and-run.md) |
| Maestro 底层 SKILL：阻塞坑点、Pnoise 限制与 OCEAN 速查 | [maestro-skill-pitfalls-and-ocean.md](references/maestro-skill-pitfalls-and-ocean.md) |
| GUI 下 Maestro 完整仿真生命周期（与 `ns-spectre-run` 的分工） | [simulation-flow.md](references/simulation-flow.md) |
| 建库、删库、重命名、绑定工艺库、管理 Library Manager 分类 | [library-python-api.md](references/library-python-api.md) |
| 通过 Virtuoso 双向导出/导入原理图网表（CDL / Spectre） | [netlist.md](references/netlist.md) |
| 不开 Maestro 用 `si -batch` 批量导出整图网表 | [batch-netlist-si.md](references/batch-netlist-si.md) |
| Cliosoft SOS 签出、签入、安全取消签出、查锁归属与超时对账 | [sos-python-api.md](references/sos-python-api.md) |
| OA 磁盘目录结构、Config/Maestro 文件与 `data.dm` 二进制格式 | [disk-layout.md](references/disk-layout.md) |
| `.cdslck` 锁文件、SOS 磁盘标记、文件格式汇总与故障速查 | [locks-and-sos-disk.md](references/locks-and-sos-disk.md) |
| 离线 `ns-cadence-search` 索引、本地 Cadence 手册与 SKILL Finder | [local-docs-and-search.md](references/local-docs-and-search.md) |
| 连接失败、CIW 卡死、端口冲突与批处理报错排查 | [troubleshooting.md](references/troubleshooting.md) |
