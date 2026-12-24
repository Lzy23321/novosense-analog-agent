# 版图 Python API

这套 Python 接口通过 SKILL 编辑 Cadence Virtuoso 版图。

**包名：** `virtuoso_bridge.virtuoso.layout`

```python
from virtuoso_bridge import VirtuosoClient
client = VirtuosoClient.from_registry(instance_id=instance_id)
# 通过 client.layout 访问
```

## LayoutEditor（上下文管理器）

收集 SKILL 命令，在 `__exit__` 时批量执行，然后自动保存。

```python
from virtuoso_bridge.virtuoso.layout import (
    layout_create_rect as rect,
    layout_create_path as path,
    layout_create_param_inst as inst,
    layout_create_via_by_name as via,
)

with client.layout.create(lib, cell) as lay:
    lay.add(rect("M1", "drawing", 0, 0, 1, 0.5))
    lay.add(path("M2", "drawing", [(0, 0), (1, 0)], 0.1))
    lay.add(inst("tsmcN28", "nch_ulvt_mac", "layout", "M0", 0, 0, "R0"))
    lay.add(via("M1_M2", 0.5, 0.25))
    # dbSave happens automatically on exit
```

### LayoutEditor 方法

| 方法 | 说明 |
|--------|-------------|
| `add(skill_cmd)` | 将 SKILL 命令（由 ops 函数生成）加入队列 |
| `close()` | 追加关闭单元视图的命令 |

## SKILL 命令生成函数（ops）

将以下函数与 `lay.add(...)` 配合使用：

**创建图形：**

| 函数 | SKILL | 说明 |
|----------|-------|-------------|
| `layout_create_rect(layer, purpose, x1, y1, x2, y2)` | `dbCreateRect` | 矩形 |
| `layout_create_path(layer, purpose, points, width)` | `dbCreatePath` | 带宽度的路径 |
| `layout_create_polygon(layer, purpose, points)` | `dbCreatePolygon` | 多边形 |
| `layout_create_label(layer, purpose, x, y, text, just, rot, font, height)` | `dbCreateLabel` | 文本标签 |

**实例与过孔：**

| 函数 | SKILL | 说明 |
|----------|-------|-------------|
| `layout_create_param_inst(lib, cell, view, name, x, y, orient)` | `dbCreateParamInst` | 放置实例 |
| `layout_create_simple_mosaic(lib, cell, *, origin, rows, cols, ...)` | `dbCreateSimpleMosaic` | 创建规则阵列 |
| `layout_create_via(via_def_expr, x, y, orient, via_params)` | `dbCreateVia` | 创建过孔 |
| `layout_create_via_by_name(via_name, x, y, ...)` | 查找过孔定义并调用 `dbCreateVia` | 按名称创建过孔 |

**读取：**

| 函数 | SKILL | 说明 |
|----------|-------|-------------|
| `layout_read_summary(lib, cell)` | 统计图形、过孔和实例数量 | 快速了解版图概况 |
| `layout_read_geometry(lib, cell)` | 导出完整几何数据 | 输出字段以制表符分隔 |
| `layout_list_shapes()` | 图形类型和 LPP（层与用途组合） | 在编辑器中作用于正在编辑的单元视图，独立调用时作用于当前窗口 |

**编辑：**

| 函数 | SKILL | 说明 |
|----------|-------|-------------|
| `clear_current_layout()` | 删除可见图形 | 清空当前版图中的可见图形 |
| `layout_clear_routing()` | 全部删除并保存 | 在编辑器中作用于正在编辑的单元视图，独立调用时作用于当前窗口 |
| `layout_select_box(bbox)` | `geSelectBox` | 框选 |
| `layout_delete_selected()` | `leDeleteAllSelect` | 删除选中对象 |
| `layout_delete_shapes_on_layer(layer, purpose)` | 遍历并删除 | 在编辑器中作用于正在编辑的单元视图，独立调用时作用于当前窗口 |
| `layout_delete_cell(lib, cell)` | 关闭后调用 `ddDeleteObj` | 删除单元 |

退出时，`create()` 和 `modify()`（以及符号编辑器）会先保存，再关闭由其打开的单元视图，释放编辑锁。如果当前窗口已经显示该版图，则复用它并保持打开。传入 `keep_open=True` 可以让编辑器使用的单元视图保持打开。

在 `client.layout.create()` 或 `modify()` 内部调用时，`layout_list_shapes`、`layout_delete_shapes_on_layer` 和 `layout_clear_routing` 作用于正在编辑的单元视图。独立调用时，它们作用于当前版图窗口；没有打开的版图窗口时会抛出异常。可传入 `cv_expr=` 显式指定单元视图。选择操作（`layout_select_box`、`layout_delete_selected`）始终作用于当前窗口。

**图层可见性：**

| 函数 | SKILL | 说明 |
|----------|-------|-------------|
| `layout_set_active_lpp(layer, purpose)` | `leSetEntryLayer` | 设置当前绘图层 |
| `layout_show_only_layers(layers)` | 全部隐藏后按需显示 | 只显示指定的 LPP |
| `layout_show_layers(layers)` | `leSetLayerVisible t` | 显示指定的 LPP |
| `layout_hide_layers(layers)` | `leSetLayerVisible nil` | 隐藏指定的 LPP |
| `layout_highlight_net(net_name)` | `geSelectNet` | 高亮网络 |
| `layout_fit_view()` | `hiZoomAbsoluteScale` | 缩放至全图 |

## 实用函数

| 函数 | 说明 |
|----------|-------------|
| `parse_layout_geometry_output(raw)` | 将 `layout_read_geometry` 的输出解析为 `[{"kind": ..., "bbox": ..., ...}]` |
| `layout_find_via_def(via_name)` | 生成按名称查找过孔定义的 SKILL 代码 |
| `layout_via_def_expr_from_name(via_name)` | 生成用于查找过孔定义的 SKILL 表达式 |

### 追加模式

大版图可分批处理：

```python
with client.layout.create(lib, cell) as lay:
    lay.add(rect("M1", "drawing", 0, 0, 10, 0.5))

with client.layout.modify(lib, cell) as lay:
    lay.add(rect("M2", "drawing", 0, 1, 10, 1.5))
```

## 使用 XStream Out 导出 GDS

`client.layout.export_gds(...)` 是 XStream Out 的高层入口。每次导出都使用独立的暂存目录。接口等待本次运行结束后发布诊断日志，只有验证通过才会发布 GDS。

```python
from pathlib import Path

from virtuoso_bridge import VirtuosoClient

client = VirtuosoClient.from_registry(instance_id=instance_id)
result = client.layout.export_gds(
    "worklib",
    "top",
    Path("artifacts/top.gds"),
    stream_map=Path("pdk/stream.map"),
    view="layout",
    log_path=Path("artifacts/top.xstream.log"),
    timeout=300.0,
    poll_interval=0.5,
    skill_timeout=30.0,
    finalization_reserve=30.0,
    cleanup_policy="success",
)

if result.ok:
    print(f"GDS: {result.local_gds_path}")
else:
    print(f"{result.status.value}: {result.reason.value}")
    for error in result.errors:
        print(f"error: {error}")
```

参数化的冒烟测试示例 `examples/01_virtuoso/layout/15_export_gds.py` 也提供相同的控制选项。

导出时，接口会设置所需的 XStream Out 表单字段，并在启动后恢复原值。**Show Completion Message Box** 是个例外：Virtuoso 会在非阻塞转换结束时读取这个选项。如果已勾选，就会弹出模态对话框，阻塞 CIW。Bridge 会取消勾选，并在本次会话中保持该状态。如果手动导出时希望看到完成提示，可在 XStream Out 表单中重新勾选。

### 本机路径与失败处理

- `output_path`、`log_path` 和 `stream_map` 均为本机路径。高层 API 在运行 Python 的主机上展开 `~` 并解析路径。
- 接口先检查输入，再构造运行结果。如果设计名称为空、超时设置无效、多个路径指向同一位置、清理策略无效，或 `finalization_reserve >= timeout`，会抛出 `ValueError`。如果映射文件不是调用端主机上已存在的普通文件，会抛出 `FileNotFoundError`。
- 输入检查通过后，启动、暂存、传输、XStream 运行、超时和发布环节的失败都会通过 `GdsExportResult` 返回。请检查 `result.ok`、`result.reason`、`result.errors` 和 `result.warnings`，不要依赖捕获异常来判断这些运行错误。

只有状态为 `ExecutionStatus.SUCCESS` 时，`result.ok` 才为真。成功意味着**本次** XStream 运行的完成记录可解析且错误数为零，同时已验证并发布这次运行在暂存目录中新生成的非空 GDS。如果日志拼接了多次运行，解析器优先用最新的 XStream 产品标记定位本次运行；没有产品标记时，就用最新的启动标记。目标位置原有的 GDS 不能作为成功依据；如果新 GDS 未通过验证，原文件会保留。

日志和 GDS 分别通过调用端主机上的临时文件替换到各自的目标位置。这两次替换不构成跨目录事务：即便 GDS 发布失败，诊断日志也可能已经可用。两个目标文件不保证同时更新。

### 结果原因的优先级

先判断各操作环节是否出错，再根据观测结果分类。分类时按下表顺序取第一个匹配项：

| 优先级 | 原因 | 含义 |
|----------|--------|---------|
| 操作环节 | `STAGING_ERROR` | 本地暂存目录创建失败，或无法检查本地暂存产物。 |
| 操作环节 | `TRANSPORT_ERROR` | 无法确定客户端使用的传输模式。 |
| 操作环节 | `PUBLICATION_ERROR` | 调用端主机上的目标位置准备、验证或文件替换失败。 |
| 1 | `REQUEST_CLEANUP_ERROR` | XStream 请求已执行，但恢复 XStream 表单原值失败。 |
| 2 | `XSTREAM_FAILURE` | 本次日志包含表示运行最终失败的标记。 |
| 3 | `MALFORMED_LOG` | 存在完成标记，但无法解析错误数或警告数。 |
| 4 | `XSTREAM_ERRORS` | 完成记录中的计数有效，且报告了至少一个错误。 |
| 5 | `SKILL_ERROR` | 启动时返回了明确的 SKILL 或 Bridge 错误，且并非超时。 |
| 6 | `MISSING_GDS` | 完成记录有效且错误数为零，但暂存目录中没有 GDS。 |
| 7 | `EMPTY_GDS` | 完成记录有效且错误数为零，但暂存的 GDS 为空。 |
| 8 | `INCOMPLETE_LOG` | 本次运行没有有效的完成记录，但启动结果明确，或已观察到本次运行的迹象。 |
| 9 | `LAUNCH_INDETERMINATE` | 启动超时符合可接受的结果未定情形，且未观察到运行迹象。 |
| 10 | `COMPLETED` | 完成记录有效且错误数为零，本次生成的 GDS 已验证并发布。 |

日志中明确报错的行仍可用于诊断。XStream 结果原因的优先级取决于完成记录中的计数以及最终失败标记。

### 清理与保留

| `cleanup_policy` | 成功时 | 未成功时 |
|------------------|-------------------|--------------------|
| `"success"` | 发布后删除运行目录。 | 保留运行目录以便诊断。 |
| `"always"` | 可以安全清理时删除运行目录。 | 只有诊断日志已安全发布到本地才删除运行目录。 |
| `"never"` | 保留运行目录。 | 保留运行目录。 |

清理会在分配的时间内尽力完成。清理失败或耗尽清理时间时，只会增加警告，导出状态和原因保持不变。`"never"` 会保留运行目录，但其中未经验证的 GDS 仍可能被删除，以免误当成可发布的结果。

只有启动超时属于可接受的结果未定情形，且随后观察到本次运行取得进展时，才会考虑调用可选的 `recovery_hook`。它最多执行一次；钩子抛出的异常会转为警告，轮询继续。默认值为 `None`，整个流程可无界面运行，也不会自行通过 X11 或对话框执行恢复。正常启动及产物没有任何进展的超时均不会调用钩子。

### XStream 纯函数

无需启动客户端即可使用请求生成函数和日志解析函数：

```python
from virtuoso_bridge.virtuoso.layout import (
    XStreamExportRequest,
    parse_xstream_log,
    xstream_export_gds_skill,
)

request = XStreamExportRequest(
    library="worklib",
    top_cell="top",
    view="layout",
    stream_file="/scratch/run/output.gds",
    layer_map="/scratch/run/stream.map",
    log_file="/scratch/run/xstream.log",
    run_dir="/scratch/run",
)
skill_source = xstream_export_gds_skill(request)

log_result = parse_xstream_log(
    """Product : Virtuoso(R) XStream Out
INFO: Translating cellview worklib/top/layout as STRUCTURE top.
INFO (XSTRM-234): Translation completed. 0 error(s) and 0 warning(s) found.
"""
)
print(log_result.completed, log_result.error_count)
```

两个函数都是确定性的纯函数，不访问文件系统、客户端、传输通道或时钟，也不会休眠。请求中的路径字符串仅按 SKILL 语法转义，原样写入，不做展开、解析、规范化或改写。`parse_xstream_log()` 只检查传入的文本，并将结果限定在最新运行标记所对应的范围内。
