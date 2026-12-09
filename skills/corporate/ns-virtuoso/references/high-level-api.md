# VirtuosoClient 高层 Python 封装速查

> 优先调用高层封装而非手写大段原生 SKILL。以下接口均已核对当前环境实装版本；需查看某个方法的全部可选参数时，直接用 `help(...)` 自查。

## 1. 客户端基础入口（`VirtuosoClient`）

```python
from virtuoso_bridge import VirtuosoClient

with VirtuosoClient.from_env(timeout=30) as client:
    # 1) 基础状态与窗口
    client.test_connection()
    lib, cell, view = client.get_current_design()
    wins = client.list_windows()

    # 2) 批量读取对象属性（大幅减少往返次数）
    rows = client.fetch('geGetEditCellView()~>instances', ["name", "cellName", "libName"])
    info = client.fetch_one('geGetEditCellView()', ["libName", "cellName", "viewName"])

    # 3) 兜底原生 SKILL / .il 文件与本机文档查询
    res = client.execute_skill("1 + 2")
    client.find_skill("dbOpenCellViewByType")
    client.search_docs("maeRunSimulation")
```

> 本地直连也可使用 `VirtuosoClient.local(host="127.0.0.1", port=<用户端口>, timeout=30)`。

## 2. ADE Maestro（`client.maestro`）

| 高频方法 | 用途 |
|---|---|
| `snapshot(output_root=None, history=None)` | 统一读取当前焦点 Maestro 窗口的测试、变量、分析与状态；传 `output_root` 可落盘快照 |
| `find_open_session()` / `open_session(lib, cell)` / `open_gui_session(...)` | 查找已有会话，或打开后台/GUI Maestro 会话 |
| `get_var` / `set_var` / `delete_var` / `set_corner` / `set_analysis` / `set_spec` | 读写设计变量、Corner、分析与规格 |
| `run_and_wait(session="", run_mode="", timeout=600)` | 触发仿真并等待完成，返回状态与历史名 |
| `read_results(session, lib="", cell="", history="", include_raw=False)` | 按已确认的历史名读取指标结果 |
| `create_netlist_for_corner(test, corner, output_dir, session="")` | 导出指定测试与 Corner 的可直接运行网表（`input.scs`） |
| `save_setup` / `close_session` / `close_gui_session` | 保存配置或按授权范围关闭会话 |

## 3. 原理图与网表（`client.schematic`）

| 高频方法 | 用途 |
|---|---|
| `read(lib=None, cell=None, include_positions=False, include_param_evidence=False)` | 统一读取原理图器件、连通性与参数证据 |
| `create(lib, cell, view="schematic")` / `modify(lib, cell, view="schematic")` | 返回 `SchematicEditor` 上下文管理器，用于受控建图/改图 |
| `check_and_save(...)` | 原理图电气检查并保存（出网表前必做） |
| `export_netlist(lib, cell, output_dir, view="schematic", simulator="spectre", run_dir=None)` | 在独立私有临时目录安全导出 Spectre 网表，不污染 `~/simulation` |
| `import_netlist(lib, cell, netlist_file, language="Spectre", overwrite=False, ...)` | 从网表导入生成原理图 |
| `plan(...)` / `create_from_plan(...)` / `import_manifest(...)` | 确定性约束规划与清单导入 |

## 4. Symbol（`client.symbol`）

| 高频方法 | 用途 |
|---|---|
| `read_ports(...)` | 读取现有 Symbol 端口定义 |
| `generate_from_schematic(lib, cell, overwrite=False)` | 按原理图自动生成 Symbol |
| `create(...)` / `modify(...)` | 受控新建或编辑 Symbol |

## 5. 版图与 GDS（`client.layout`）

| 高频方法 | 用途 |
|---|---|
| `create(...)` / `modify(...)` | 返回 `LayoutEditor` 上下文管理器 |
| `export_gds(library, cell, output_path, stream_map=..., view="layout", log_path=None)` | 无副作用 XStream Out 导出 GDS 并返回结构化结果 |

## 6. 库与工艺管理（`client.library`）

> 只读找库、浏览 Cell/View 与查磁盘路径请优先用 **`virtuoso_design_library`**；仅当需要写操作或核对当前 CIW 内存库表时调用以下接口：

| 高频方法 | 用途 |
|---|---|
| `list()` / `get(name)` / `get_technology_library(name)` | 读取当前 Virtuoso 会话可见的库与绑定工艺库 |
| `create(name, path, technology_library=None)` / `set_technology_library(...)` | 新建设计库并绑定工艺库（带回读校验） |
| `rename(old, new)` / `delete(name)` | 高风险操作：须先获工程师确认，无强制覆盖 fallback |
| `list_categories` / `create_category` / `add_cell_to_category` / `remove_cell_from_category` | 管理库内顶层 Category 分组 |
