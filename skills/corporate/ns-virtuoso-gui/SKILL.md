---
name: ns-virtuoso-gui
description: 仅当用户明确要求操作正在打开的 Virtuoso 图形界面（读写原理图、Symbol、版图、导出 GDS）或明确指定通过 ADE Maestro 跑仿真与快照时使用本技能。普通电路仿真默认走 ns-spectre-run；只读查库找路径直接用 virtuoso_design_library。
metadata:
  title: Virtuoso 界面与 ADE Maestro 操作
  category: eda-tool
  tier: catalog
---
# Virtuoso 界面与 ADE Maestro 操作

本技能通过 `virtuoso-bridge` 与工程师**正在运行的 Cadence Virtuoso 会话**交互：Python 跑在本机，SKILL 在目标 Virtuoso 的 CIW 进程里执行。

## 1. 先选最轻量、最安全的入口

| 需求 | 推荐入口 | 为什么 |
|---|---|---|
| 普通电路仿真（未指定用 Maestro） | **`ns-spectre-run`** | 不占 GUI/CIW、没弹窗风险、能并行且快得多 |
| 查当前工作区有哪些库/Cell/View、找磁盘路径、解析 `@clv[...]` | **`virtuoso_design_library` 工具** | 直接读 `cds.lib` 与磁盘，不占 CIW 单线程队列 |
| 明确要求改打开中的原理图/Symbol/版图、导 GDS、跑 Maestro | **`VirtuosoClient` 高层封装**（`client.maestro` / `schematic` / `symbol` / `layout` / `library`） | 自带检查、保存与回读校验，比手写几十行 SKILL 稳得多 |
| 高层封装没覆盖的长尾操作 | `virtuoso-bridge eval 'EXPR'` 或 `client.execute_skill(...)` | 原生 SKILL 兜底；调用前先用 `virtuoso-bridge skill-find <函数>` 查准签名 |

## 2. 动手前先只读体检

1. 先跑 `virtuoso-bridge status` 看本机 daemon 与目标 CIW 通不通；不通时跑只读 `virtuoso-bridge doctor` 定位原因（不改状态、不关弹窗）。
2. 连接时直接用默认 `python3`（底座已内置 `virtuoso_bridge` 并配好按用户隔离的端口）：
```python
from virtuoso_bridge import VirtuosoClient

with VirtuosoClient.from_env(timeout=30) as client:
    assert client.test_connection()
    lib, cell, view = client.get_current_design()
```
3. 拿不准高层封装的参数名时，直接对对象跑 `help(client.maestro.snapshot)` 查看真实签名，不要凭记忆猜。

## 3. 修改电路与高风险确认

- **新建和修改分开**：新建设计或获准替换时才用 `create()`；改已有电路一律用 `modify()`，保留工程师原来的其他器件和连线，不要先删旧 Cell 再重建。
- **改完器件尺寸一定要刷 CDF 回调**：修改 MOS/无源器件尺寸后，必须走封装的回调刷新并回读确认（注意不同 PDK 里 `nf` 和 `fingers` 含义不同），再做 `check_and_save` 和出网表，否则 `as/ad/ps/pd` 还是旧值。
- **先问过工程师再做的操作**：覆盖已有 cellview、删除或重命名设计库、关闭或清空已打开的 Maestro 窗口/历史记录、向共享 CIW 注入批量改动。

## 4. 保护工程师正在用的 Virtuoso 界面

- **不要用文本工具直接读二进制文件**：`*.oa`、`active.state`（IC26.1 只有首行是 XML 注释，后面全是二进制压缩数据）、`*.psf` 读出来全是乱码，会白白撑爆上下文。离线看 Maestro 配置只读纯文本 `maestro.sdb` 或历史网表 `netlist/input.scs`。
- **不要擅自替工程师关不明弹窗**：发现 CIW 卡住时，先用只读 `virtuoso-bridge inspect-dialogs` / `list-windows` 看清楚是什么弹窗；来源不明的对话框（保存提示、License 提示、工程师正在填的表单）交给工程师本人处理，别自动按回车或取消。
- **超时不代表失败**：命令超时没返回时，CIW 里可能还在跑，先查当前历史和窗口状态，别盲目重发写操作或重启 daemon。
- **留意 CIW 单线程和 32 位整数**：CIW 里的 SKILL 是单线程排队的，长操作会堵住后面的请求；SKILL 整数只有 32 位有符号，大整数运算会静默溢出，数值统计全部放回 Python 算。

## 5. 深入参考（按需读取）

| 场景 | 文件 |
|---|---|
| `client.maestro` / `schematic` / `symbol` / `layout` / `library` 常用接口与示例 | [references/high-level-api.md](references/high-level-api.md) |
| 弹窗排查、`.cdslck` 锁文件避坑与无 GUI `si -batch` 批量出网表 | [references/ciw-and-safety.md](references/ciw-and-safety.md) |
| ADE Maestro 会话模式选择、快照读数、Corner 出网表与连接排障 | [references/maestro-flow.md](references/maestro-flow.md) |
| 常见报错速查（32 位溢出、CDF 漏刷、连接拒绝、弹窗阻塞） | [references/troubleshooting.md](references/troubleshooting.md) |
