# 从已有设计重建原理图

读取已有原理图、映射到统一格点，并用短线标签（stub）重新整洁绘制。适用于从参考设计学习布局风格或快速生成衍生变体。

## 第一步：读取原始原理图

提取器件实例、连接关系以及坐标位置：

```python
data = client.schematic.read(LIB, CELL, include_positions=True)
# data["instances"] 包含每个实例的 xy、orient、params 和 terms
```

## 第二步：映射到格点

分析相对位置，在均匀格点上分配 `(col, row)`：

- 按 y 坐标排序实例 -> 划分行（纵向分层）
- 在每一行内按 x 坐标排序 -> 划分列
- 识别差分对（同行且 x 轴对称）-> 左侧用 `R0`，右侧用 `MY`
- 选择合适的 `GRID` 间距（1.5 通常正好能让短线标签互不碰撞）

为了保证生成结果可复现，建议优先使用约束规划器（constraint planner）而非手工指定坐标。它用纯 Python 实现了上述固定规范，能在编辑前报告硬冲突，并记录每一次软规则放宽（relaxation）：

```python
from virtuoso_bridge.virtuoso.schematic import SchematicPlanRequest

request = SchematicPlanRequest.from_readback(data, grid_spacing=1.5)
plan = client.schematic.plan(request)
client.schematic.create_from_plan(DST_LIB, DST_CELL, plan)
plan.verify_readback(
    client.schematic.read(DST_LIB, DST_CELL, include_positions=True)
).require_valid()
```

当重建过程需要应用差分对或输出级等模拟领域规范时，请显式提供 `DifferentialPairConstraint` 和 `output_stage=True` 元数据；规划器刻意避免根据网络名或器件名猜测设计意图。

## 第三步：重新绘制

按格点放置器件、短线标签与引脚：

```python
GRID = 1.5

# 以 (name, cell, col, row, orient) 定义摆放位置
INSTANCES = [
    ("M_TAIL", "nch_ulvt_mac", 1.5, 0, "R0"),   # 居中放置
    ("M_INP",  "nch_ulvt_mac", 1,   1, "R0"),    # 差分对左侧
    ("M_INN",  "nch_ulvt_mac", 2,   1, "MY"),    # 差分对右侧（水平镜像）
    ...
]

# 以 (name, drain, gate, source, body) 定义连接关系
LABELS = [
    ("M_TAIL", "VS",  "CLK",  "GND", "GND"),
    ("M_INP",  "VN1", "VINP", "VS",  "GND"),
    ...
]

with client.schematic.create(LIB, CELL) as sch:
    for name, cell, col, row, orient in INSTANCES:
        sch.add(inst(PDK, cell, "symbol", name, col * GRID, row * GRID, orient))
    for name, d, g, s, b in LABELS:
        sch.add_net_label_to_transistor(name,
            drain_net=d, gate_net=g, source_net=s, body_net=b)
    # 引脚统一放在最左侧独立列
    sch.add(pin("VINP", -1 * GRID, 1 * GRID, "R0", direction="input"))
    ...
```

## 核心规范

- **格点间距 1.5** —— 留出足够空间避免短线标签重叠。过小（< 1.0）容易碰撞，过大（> 2.0）则浪费画布空间。
- **差分对朝向：R0 / MY** —— 左侧器件用 `R0`，右侧器件用 `MY`，位于同一行且列坐标对称。
- **纵向分层** —— NMOS 放下方（低行号），PMOS 放上方（高行号）。同一级内从下到上依次为：电流源 -> 信号通路 -> 负载。
- **独立引脚列** —— 引脚始终放在所有晶体管左侧（例如 `col = -1`）。
- **输出级向右偏移** —— 放在第 5–6 列，与核心级拉开区分。
- **无需长走线** —— 只使用 `add_net_label_to_transistor`。同名网络在电气上自动连通。
- **用 CIW 截图核验** —— 每次运行后检查是否存在 `PARSER WARNING` 或 `schCheck` 报错。
