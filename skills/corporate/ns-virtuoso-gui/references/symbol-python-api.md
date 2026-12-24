# Symbol Python API

Cadence Virtuoso 符号（symbol）生成、编辑与回读的 Python 封装（本机直接用 `python3` 调用）。

**包名：** `virtuoso_bridge.virtuoso.symbol`

```python
from virtuoso_bridge import VirtuosoClient

client = VirtuosoClient.from_registry(instance_id="<instance_id>")  # 沙盒读不到注册表时用 VirtuosoClient.local(port=port)
```

## 从原理图生成符号（Generate From Schematic）

```python
result = client.symbol.generate_from_schematic(
    "demoLib",
    "nand2",
    schematic_view="schematic",
    symbol_view="symbol",
    sort_pins="geometric",
    overwrite=False,
    timeout=60,
)
```

该辅助方法会先在唯一的临时视图上运行 `schSchemToPinList` 和 `schPinListToSymbol`，校验其端口及有效引脚顺序，随后在同一个 SKILL 事务中安装并验证目标符号视图。

- `sort_pins` 接受 `"alphanumeric"`、`"geometric"` 或 `None`。传入具体值时会临时覆写 `ssgSortPins`，并在修改目标视图前恢复原值。该设置仅控制符号上的物理引脚排布，不影响 `pin_order` 返回的逻辑顺序。
- `overwrite` 默认为 `False`。当设为 `True` 时，只有在临时视图校验通过后才会替换已有目标。如果目标视图正处于打开状态，请求会被拒绝；否则辅助方法会先创建私有备份，若复制或最终校验失败则自动回滚恢复。
- `SymbolGenerationResult.action` 的取值为 `"created"` 或 `"replaced"`。
- `terminal_names` 包含生成的端口名称列表。
- `pin_order` 是 Cadence 的 `schGetPinOrder()` 返回的有效顺序（优先解析显式 `portOrder`，否则返回原生默认顺序）。

临时视图清理、备份、引脚排序设置恢复以及回滚过程中的任何失败都会明确上报，而不会被降级为 CIW 警告。如果回滚本身失败，异常信息中会标明保留的备份视图名称，便于人工恢复。

## 读取端口信息（Read Ports）

```python
ports = client.symbol.read_ports("demoLib", "nand2")
```

返回的字典包含 `terms`、`labels`、`selectionBoxes`、`pinOrder`、`portOrder` 和 `termOrder`。每条 label 记录均包含文本内容、标签类型、图层（layer）、用途（purpose）、坐标、对齐方式（justification）、朝向、字体、高度以及边界框（bounding box）。这些字段非常重要，因为单看标签类型并不能唯一确定符号标签的语义：位于 `pin/label` 上的普通标签是引脚名，而位于 `annotate/drawing` 上的普通标签仅仅是绘图注释文字。

`pinOrder` 是 `schGetPinOrder()` 给出的有效顺序，`portOrder` 是符号原生的属性，而 `termOrder` 则单独保留，以兼容旧有调用方及手工绘制的符号。

## 创建或修改符号

使用 `client.symbol.create()` 明确覆盖/新建符号视图，或使用 `client.symbol.modify()` 在现有符号视图上追加内容。两个上下文管理器均使用 `virtuoso_bridge.virtuoso.symbol.ops` 导出的构建函数。在退出上下文执行保存之前，编辑器会通过 Cadence 专用于符号的 `schSymbolToPinList()` API 校验当前打开的符号能否正常生成引脚列表。Cadence 会对非符号 cellview 报 `SCH-1004` 错误，引脚列表生成失败也会导致本次操作失败。该校验不执行原理图连通性检查、SRC 或 VIC；`schCheck()` 依然仅适用于原理图。

### 绘图图形与语义标签

几何构建函数用于创建普通的数据库图形：

```python
from virtuoso_bridge.virtuoso.symbol import (
    symbol_create_ellipse,
    symbol_create_instance_label,
    symbol_create_label,
    symbol_create_line,
    symbol_create_logical_label,
    symbol_create_pin,
    symbol_create_pin_name,
    symbol_create_polygon,
    symbol_create_rect,
    symbol_create_selection_box,
    symbol_set_term_order,
)
```

`symbol_create_label()` 仅用于非语义的绘图说明文字。凡是需要 Virtuoso 在实例化时识别解析的标签，都必须使用对应的专用构建函数。它们底层调用 `schCreateSymbolLabel`，并应用当前会话的 `schSymbolLabelChoices` 映射：

| 语义 | 构建函数 | Label choice | 默认文本 | 类型 | 图层/用途 |
|---|---|---|---|---|---|
| 引脚名 | `symbol_create_pin_name` | `pin name` | 引脚名 | `normalLabel` | `pin/label` |
| 实例名 | `symbol_create_instance_label` | `instance label` | `[@instanceName]` | `NLPLabel` | `instance/label` |
| 逻辑/器件名 | `symbol_create_logical_label` | `logical label` | `[@partName]` | `NLPLabel` | `device/label` |

不要把 `[@instanceName]` 或 `[@partName]` 当作普通标签创建后再手动修改 `labelType`。特别需要注意，`ILLabel` 并不是这两类标签的原生类型——`ILLabel` 通常用于模拟标注表达式，例如 `cdsName()`、`cdsTerm()` 和 `cdsParam()`。

`symbol_create_pin(..., label=True)` 会通过原生的 `pin name` 选项自动创建可见引脚名。仅当你想用 `symbol_create_pin_name()` 单独摆放引脚名位置时，才设置 `label=False`。

### 选择框（Selection box）

每个手工绘制的符号都应该包含一个选择框，这样实例化到原理图后才能被正常框选和预选（preselect）：

```python
symbol.add(symbol_create_selection_box(-1.5, -1.0, 1.5, 1.0))
```

该构建函数会在 `instance/drawing` 图层上创建矩形，与 Cadence 原生符号生成器保持一致。选择框的尺寸应包住符号的引脚原点与器件本体图形；实例名和逻辑名标签无需将其撑大。由于绘图完全由调用方控制，编辑器不会自动推断选择框几何尺寸。

### 完整的手工绘制符号示例

```python
with client.symbol.create("demoLib", "prettyBlock") as symbol:
    symbol.add(symbol_create_polygon(
        "device", "drawing",
        [(-1.0, -0.75), (-1.0, 0.75), (1.0, 0.0)],
    ))

    symbol.add(symbol_create_pin(
        "VIN", -1.5, 0.25,
        direction="input",
        label_x=-0.9,
        label_y=0.25,
    ))
    symbol.add(symbol_create_pin(
        "VOUT", 1.5, 0.0,
        direction="output",
        label_x=0.9,
        label_y=0.0,
        label_justification="centerRight",
    ))

    symbol.add(symbol_create_instance_label(0.0, 1.0))
    symbol.add(symbol_create_logical_label(0.0, -1.0))
    symbol.add(symbol_create_selection_box(-1.5, -0.75, 1.5, 0.75))
    symbol.add(symbol_set_term_order(["VIN", "VOUT"]))
```

创建完成后，请调用 `client.symbol.read_ports()` 进行结构化核验，而不要只肉眼检查可见文本。一个规范的手工绘制符号应当满足：引脚名标签为 `pin/label + normalLabel`，实例名标签为 `instance/label + NLPLabel`，逻辑名标签为 `device/label + NLPLabel`，并且存在且仅存在一条 `selectionBoxes` 记录。
