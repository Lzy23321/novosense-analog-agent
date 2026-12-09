---
name: ns-virtuoso
description: 仅当用户明确要求操作正在运行的 Virtuoso GUI、读写/修改原理图/Symbol/版图、导出 GDS、或明确指定通过 ADE Maestro 运行仿真与快照时使用本技能。普通仿真请求默认走 ns-spectre；只读查库找路径先用 virtuoso_design_library。
metadata:
  title: Virtuoso 交互与 Maestro 操作规范
  category: eda-tool
  tier: catalog
---
# Virtuoso 交互与 Maestro 操作规范

本技能用于通过 `virtuoso-bridge` 与**当前正在运行的 Cadence Virtuoso 进程**交互。Python 运行在客户端，SKILL 运行在目标 Virtuoso 的 CIW 进程内。

## 1. 工具选型路由（先选最省、最安全的入口）

| 任务场景 | 首选入口 | 原因 |
|---|---|---|
| **所有普通电路仿真（用户未明确指定 Maestro）** | **默认走 `ns-spectre`** | 无需 GUI/CIW、免去 Bridge 探测与弹窗风险、可并行且更稳定 |
| 查当前工作区有哪些库/Cell/View、找磁盘路径、解析 `@clv[lib/cell/view]` | **M2 只读工具 `virtuoso_design_library`** | 无需开 Virtuoso、不占 CIW 单线程队列、认当前工作区 `cds.lib` 与环境变量 |
| 用户明确指定的 Virtuoso / Maestro 操作（Maestro 快照/仿真、原理图/Symbol/版图读写、GDS 导出、建库绑定） | **`VirtuosoClient` 高层 Python 封装**（`client.maestro` / `schematic` / `symbol` / `layout` / `library`） | 一行封装顶几十行手写 SKILL，自带检查、保存与回读校验 |
| 单条只读查询或高层未覆盖的长尾操作 | `virtuoso-bridge eval 'EXPR'`、`load FILE.il` 或 `client.execute_skill(...)` | 原生 SKILL 兜底；调用前务必先用 `virtuoso-bridge skill-find <函数>` 核对签名 |

## 2. 操作前检查（只读先行）

1. 先用 `virtuoso-bridge status` 确认本机 daemon 与目标 CIW 已连通；异常时运行只读体检 `virtuoso-bridge doctor`（不改状态、不关弹窗）。
2. 连接客户端优先复用用户配置（Python 路径可由 `head -n1 "$(command -v virtuoso-bridge)"` 获取）：
```python
from virtuoso_bridge import VirtuosoClient

with VirtuosoClient.from_env(timeout=30) as client:
    assert client.test_connection()
    lib, cell, view = client.get_current_design()
```
3. 如需查看某个高层封装方法的完整参数签名，直接对已安装对象跑 `help(client.maestro.snapshot)` 等内省命令，**不要靠记忆猜参数名**。
4. 核对原生 SKILL 函数或 PDK 器件 CDF 参数时，优先使用 `virtuoso-bridge skill-find` / `skill-info` / `doc-search`（或后续公司知识库），绝不凭空编造函数名。

## 3. 写入、回调与高风险审批红线

- **新建 vs 修改严格区分**：新建或经明确授权替换时用 `create()`；改已有设计一律用 `modify()`，保留无关器件与工程师原有编辑。**新建不是先删除旧 Cell 的授权。**
- **改参必刷 CDF 回调**：修改 PDK 器件尺寸/参数后，必须使用封装的回调刷新机制或验证对应 CDF 回调已执行；`nf` 与 `fingers` 随 PDK 不同不可混用。改完先回读连通性与参数，再 `check_and_save` 后出网表。
- **高风险操作必须先获工程师明确确认**：覆盖已有 cellview、删除/重命名设计库、关闭或清空工程师已打开的 Maestro 窗口/历史记录、向共享 CIW 注入批量破坏性操作。

## 4. 共享 CIW 与文件安全铁律

- **严禁直接读取二进制/压缩文件**：禁止用 `read`/`cat`/`sed` 读取 `*.oa`、`active.state`（IC26.1 仅首行是 XML 注释，后续为二进制压缩载荷）、`*.psf` 等文件，避免向模型注入大量乱码；离线查看历史配置只读纯文本 `maestro.sdb` 或历史仿真目录中的 `netlist/input.scs`。
- **严禁自动关闭不明弹窗**：发现 CIW 卡住或阻塞时，先用只读 `virtuoso-bridge inspect-dialogs` / `list-windows` 查明原因；**未知来源弹窗必须交由工程师处理，严禁自动按 Enter/Cancel 或强关当前表单**。
- **超时不等于失败**：命令超时未返回时，**禁止盲目重发写操作、禁止重启 daemon 或清空会话**；应先核对原请求历史与当前 CIW 状态再决定恢复动作。
- **注意单线程排队与 32 位整数坑**：CIW 内 SKILL 单线程串行执行，长耗时操作会阻塞后续 `eval`；SKILL 整数为 32 位有符号数，大整数计算会静默溢出，数值统计一律放回 Python 计算。

## 5. 按需参考资料

| 场景 | 读取文件 |
|---|---|
| `client.maestro` / `schematic` / `symbol` / `layout` / `library` 高层封装速查与示例 | [references/high-level-api.md](references/high-level-api.md) |
| 共享 CIW 弹窗安全守则、`.cdslck` 锁文件避坑与无 GUI `si -batch` 批量出网表 | [references/ciw-and-safety.md](references/ciw-and-safety.md) |
| ADE Maestro 会话模式选择、快照/读数、Corner 出网表与本机连接排障 | [references/maestro-flow.md](references/maestro-flow.md) |
| 高频排障速查（32 位溢出、CDF 回调漏刷、连接拒绝、弹窗阻塞、权限报错） | [references/troubleshooting.md](references/troubleshooting.md) |
