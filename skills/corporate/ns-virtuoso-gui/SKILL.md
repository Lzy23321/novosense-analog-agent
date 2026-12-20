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

按任务选择接口，避免占用 GUI License：

- **只读查库、列 Cell、找路径**：直接调用 DSH 工具 `virtuoso_design_library`（零 Virtuoso 启动、零 License）。
- **独立 Spectre 网表仿真与波形分析**：使用 `ns-spectre-run`，无需打开 GUI。
- **Virtuoso 设计操作与 ADE Maestro**：按下方规则选择会话，结构化读写用底座默认 `python3` 调用 `virtuoso_bridge`。离线查手册、SKILL 函数或只读查库无需启动或检查会话。

## 0. 先选会话，改已有 CellView 前做预检

禁止在 `bash` 中直接启动 Virtuoso（含 `virtuoso -nograph`、`icfb`、`layoutPlus`）。命中时工具直接拒绝，不弹审批框，会话继续。不要重试原命令，也不要改用其他 Shell、Python 或临时脚本启动。

- **明确操作用户已打开的目标 GUI**：首次操作该实例前调用一次 `virtuoso_check_connection` 检查 Bridge 和 CIW。同一实例后续正常时无需重复检查。Bridge 断开时按连接卡片提示恢复连接，或请用户执行 `novalab virtuoso-hook install` 使下次启动自动连接。
- **需要设计操作且目标 GUI 未打开、状态未知或用户明确允许后台执行**：调用一次 `virtuoso_ensure_session`。优先复用同一 `cds.lib` 的空闲 GUI，否则自动在隔离的后台 Xvfb 中启动受管实例。本轮沿用返回的 `instance_id` 和端口，勿切换到默认端口。受管实例在本轮由当前会话独占，轮次结束或取消后才开始空闲计时（默认 300 秒），下一轮需要后台操作时重新获取。用户 GUI 永不由池回收。
- **后台池禁用或启动失败**：说明具体原因和下一步，停止重试。遇到 `MANAGED_DISABLED` 时请用户在目标工程目录启动 GUI 并连接 Bridge，勿自行修改站点配置。
- **多个实例无法区分**：调用 `virtuoso_list_instances` 查看工程路径和端口，请用户选择 `instance_id`，后续操作沿用同一 ID，不猜端口。

**所有模式下修改已有 CellView 前**调用 `virtuoso_preflight_cellview`，失败即停，只修改和验证 `target`。有锁、GUI 已打开或状态不明时，自动从磁盘版本创建 `<cell>__ai_draft_*`（不含未保存内容）。勿删锁或写回原图；完成后向工程师报告草稿路径、验证结果和 `engineer_notice`，请其确认是否合并，合并前核对原图未变。

## 1. 选最小的接口，绝不手写大段裸 SKILL

底座已自带离线 `python3`（含 `virtuoso_bridge`）、`virtuoso-bridge` CLI 与 `ns-cadence-search` 离线索引检索，多用户端口已按账号 UID 自动隔离（`NOVOSENSE_BRIDGE_PORT` / `RB_PORT`），本机直连无需 SSH：

```bash
# 已确认默认端口对应目标实例时，可获取窗口快照
virtuoso-bridge snapshot
# 离线查 SKILL 函数与官方手册
ns-cadence-search search "dbOpenCellViewByType" --kinds skill
```

```python
# 结构化设计操作：一次脚本完成读写、循环与校验
from virtuoso_bridge import VirtuosoClient

client = VirtuosoClient.from_registry(instance_id="<instance_id>")  # 替换为已选实例 ID
# 高层域：client.schematic / client.symbol / client.layout / client.library / client.maestro / client.sos
```

若受限沙盒看不到宿主机注册表，用 `VirtuosoClient.local(port=port)` 指向 `virtuoso_check_connection` 或 `virtuoso_ensure_session` 返回的端口，核对 PID 后再操作。仅在确认默认端口对应目标实例时使用 `VirtuosoClient.from_env()`，不要回退到其他实例。

只有在高层 SDK 未覆盖时，才用 `client.execute_skill(...)` 或 `client.load_il(...)` 兜底；写任何 SKILL 函数前先用 `ns-cadence-search` 或本地手册核对签名，不要凭记忆编造函数名和参数顺序。

## 2. 动手前的四条高频底线

1. **改现有图用 `modify()`，建新图才用 `create()`**：`create()` 会覆盖已有视图并重置参数，绝不擅自删除已有 Cell；画原理图/测试台接地**必须放 `analogLib/gnd`（连全局 `gnd!`）**，禁止只把线网命名为 `"0"` 当地（网表器会重命名成浮空网络 `_net0`）；改完务必回读并 `check_and_save`。
2. **接手 Maestro 先 `open_gui_session()` 再 `snapshot()`**：不要手写 `cat active.state` 读大 XML 或盲猜 `maeGetTests`，用 GUI 打开并拍一次快照就能一把看清全部 Test/DUT/变量/分析/输出/Corner。
3. **CIW 超时或报 `IPC lane is busy`**：在受限沙盒模式下，`bash` 看不见宿主机 PID。为在所有权限模式下稳定排障，统一调用宿主机工具 `virtuoso_check_connection` 读取阻塞的 X11 弹窗和对应的 `CDS.log`。核对窗口 ID 和完整标题后，用 `virtuoso_dismiss_dialog(window_id, expected_title, action, instance_id)` 精准关窗，修复根因后继续。写操作超时先核对结果再决定是否重试，不要擅自重启忙碌的 daemon。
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
