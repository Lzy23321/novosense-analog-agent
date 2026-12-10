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
- **未连通时直接交还用户**：工具会自动在对话框里展示完整启动与 `load(...)` 加载命令并结束本轮，**绝不要**去 `bash` 里私启 `virtuoso -nograph` 绕路。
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

client = VirtuosoClient.from_env()  # 自动读取本机隔离端口
# 高层域：client.schematic / client.symbol / client.layout / client.library / client.maestro / client.sos
```

只有在高层 SDK 未覆盖时，才用 `client.execute_skill(...)` 或 `client.load_il(...)` 兜底；写任何 SKILL 函数前先用 `ns-cadence-search` 或本地手册核对签名，不要凭记忆编造函数名和参数顺序。

## 2. 动手前的三条安全底线

1. **改现有图用 `modify()`，建新图才用 `create()`**：`create()` 会覆盖已有视图，绝不擅自删除已有 Cell；改完后必须回读连通性/参数并执行 `check_and_save`。
2. **尊重共享 CIW，绝不盲点弹窗、绝不盲目重试**：遇到模态框卡住或请求超时（结果待确认），先查状态/对账（`reconcile`）再决定下一步，**绝不自动敲回车/点取消，也不要擅自重启忙碌的 daemon**。
3. **二进制文件禁止用文本工具修改**：`sch.oa`、`symbol.oa`、`layout.oa` 和 `data.dm` 均为二进制（用 `sed` 改 `data.dm` 会直接损坏属性包）；跨目录复制库时排除 `*.cdslck*`，避免带入旧锁。

## 3. 按当前任务只读对应分册（不要一次全读）

每份分册聚焦单一主题且控制在安全长度内，按需用 `read()` 读取当前任务需要的 1～2 份即可：

| 你要做什么 | 读取哪份参考分册 |
|---|---|
| 本机连接、多用户端口、`doctor` 体检、`Next License` 弹窗坑 | [connection-and-client.md](references/connection-and-client.md) |
| 共享 CIW 弹窗防卡死、请求回执与超时对账恢复 | [shared-ciw-dialogs.md](references/shared-ciw-dialogs.md) |
| 原理图读写、编辑、Check&Save 与 SMIC18 CDF 回调注意点 | [schematic-python-api.md](references/schematic-python-api.md) |
| 原理图确定性约束布局规划器（网格、差分对对称、回读校验） | [schematic-planner.md](references/schematic-planner.md) |
| 原理图底层 SKILL 与 PDK CDF 回调细节 | [schematic-skill-api.md](references/schematic-skill-api.md) |
| 照现有原理图翻画/重建新原理图 | [schematic-recreation.md](references/schematic-recreation.md) |
| 跨工艺 Manifest 精确坐标导入原理图 | [schematic-manifest-import.md](references/schematic-manifest-import.md) |
| 从原理图一键生成 Symbol、手工绘制、引脚顺序与回读校验 | [symbol-python-api.md](references/symbol-python-api.md) |
| 版图读写、PCell/阵列/Via/层控制、以及 XStream Out 导出 GDS | [layout-python-api.md](references/layout-python-api.md) |
| 版图底层 SKILL 原语与视图缩放检查 | [layout-skill-api.md](references/layout-skill-api.md) |
| Maestro 会话管理、历史保留与蒙特卡洛（MC）配置 | [maestro-session-and-mc.md](references/maestro-session-and-mc.md) |
| Maestro 降噪快照、结果读取、波形导出与 ViVA 查看 | [maestro-snapshot-and-results.md](references/maestro-snapshot-and-results.md) |
| Maestro 写入 Test/Analysis/Output/Spec/Var/Param/Corner | [maestro-setup.md](references/maestro-setup.md) |
| Maestro 运行仿真、异步作业、导出、ADE 迁移与保存 | [maestro-run-and-export.md](references/maestro-run-and-export.md) |
| Maestro 底层 SKILL：会话/读取/建测试/分析/变量 | [maestro-skill-setup.md](references/maestro-skill-setup.md) |
| Maestro 底层 SKILL：Corner/运行/结果读取 | [maestro-skill-corners-and-run.md](references/maestro-skill-corners-and-run.md) |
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
