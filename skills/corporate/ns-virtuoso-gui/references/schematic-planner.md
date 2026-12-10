# 原理图确定性约束规划器（SchematicPlanner）

## 确定性约束规划（Deterministic Constraint Planning）

当需要让原理图摆放规则可复现，且在修改 Virtuoso 之前就先暴露冲突时，可以使用可选的纯 Python 侧规划器。它保持连接关系显式定义，并复用现有的 `SchematicEditor`；它不会自动综合拓扑，也不会自动布线。

```python
from virtuoso_bridge.virtuoso.schematic import (
    DeviceKind,
    DifferentialPairConstraint,
    GridPositionConstraint,
    SchematicInstanceSpec,
    SchematicPinSpec,
    SchematicPlanRequest,
)

request = SchematicPlanRequest(
    instances=[
        SchematicInstanceSpec("M_TAIL", PDK, NCH, kind=DeviceKind.NMOS,
            terminals={"D": "VS", "G": "BIAS", "S": "VSS", "B": "VSS"}),
        SchematicInstanceSpec("M_INP", PDK, NCH, kind=DeviceKind.NMOS,
            terminals={"D": "VOP", "G": "VINP", "S": "VS", "B": "VSS"}),
        SchematicInstanceSpec("M_INN", PDK, NCH, kind=DeviceKind.NMOS,
            terminals={"D": "VON", "G": "VINN", "S": "VS", "B": "VSS"}),
    ],
    pins=[SchematicPinSpec("VINP", "input", row=1)],
    positions=[GridPositionConstraint("M_TAIL", col=1.5, row=0)],
    differential_pairs=[
        DifferentialPairConstraint("M_INP", "M_INN", row=1, center_col=1.5)
    ],
)

plan = client.schematic.plan(request)
client.schematic.create_from_plan(lib, cell, plan)  # 包含 schCheck + save
report = plan.verify_readback(
    client.schematic.read(lib, cell, include_positions=True)
)
report.require_valid()
```

内置规则涵盖 1.5 单位格点、NMOS/PMOS 分层行排布、`R0`/`MY` 差分对对称、独立引脚列以及输出级列偏移。`GridPositionConstraint` 和 `DifferentialPairConstraint` 支持 `strength=ConstraintStrength.HARD` 或 `.SOFT`：

- 相互冲突的硬约束会在执行任何编辑前抛出 `SchematicPlanningError`；
- 被放宽（relaxed）的软约束会完整记录在 `plan.diagnostics` 中；
- 输入顺序不会影响最终生成的规划结果。

如需重建已有设计，可先读取坐标位置并转换为规划请求：

```python
source = client.schematic.read(src_lib, src_cell, include_positions=True)
request = SchematicPlanRequest.from_readback(source)
plan = client.schematic.plan(request)
client.schematic.create_from_plan(dst_lib, dst_cell, plan)
```

完整的验收示例、冲突模型以及明确的非目标（non-goals）可对照上游示例 `examples/01_virtuoso/schematic/12_plan_differential_pair.py` 与设计文档 `docs/adr/0002-deterministic-schematic-planner.md`。

### 精确坐标清单导入（Exact-coordinate manifest import）

当源编辑器已经给出了器件原点、变换方向、端点坐标、拐点、节点（junction）以及重复端口时，可以通过显式的 PDK 工艺映射表（process map）原样保留该画法：

```python
result = client.schematic.import_manifest(
    "source.json",
    "process-map.json",
    processes=["pdk180", "pdk28"],
    cells=["ota", "strongarm"],
)
pngs = client.schematic.capture_import_result(result, "output/evidence")
```

该路径会在导入前探测线上 master 符号的引脚中心位置，通过精确的轴向约束将源几何适配到目标符号的引脚偏移量，同时建立命名连接关系与可见走线，运行 `schCheck`，并通过回读验证结果。它不会猜测拓扑、摆放位置或 PDK 名称。JSON 契约详见 [schematic-manifest-import.md](schematic-manifest-import.md)。

### SKILL 构建函数（ops）

配合 `sch.add(...)` 使用：

| 函数 | 对应 SKILL | 说明 |
|------|------------|------|
| `schematic_create_inst_by_master_name(lib, cell, view, name, x, y, orient)` | `dbOpenCellViewByType` + `dbCreateInst` | 放置器件实例 |
| `schematic_create_wire(points)` | `schCreateWire` | 按点列表绘制连线 |
| `schematic_create_wire_label(x, y, text, just, rot)` | `schCreateWireLabel` | 添加线标（wire label） |
| `schematic_create_pin(name, x, y, orient, *, direction)` | `schCreatePin` | 添加端口引脚（pin） |
| `schematic_create_pin_at_instance_term(inst, term, pin, *, direction, orientation)` | 在端口中心执行 `schCreatePin` | 在器件端口处放置引脚 |
| `schematic_create_wire_between_instance_terms(from_inst, from_term, to_inst, to_term)` | 在两个端口中心间执行 `schCreateWire` | 连接两个器件端口 |
| `schematic_label_instance_term(inst, term, net)` | 短线（wire stub）+ 标签 | 给器件端口打网络标签 |
| `schematic_create_net_stub(net, x, y, *, direction, length)` | wire + `schCreateWireLabel` | 创建短的命名电气连接线头 |
| `schematic_create_net_expression(net, expression, x, y)` | `schCreateNetExpression` | 挂载继承连接（inherited-connection）表达式 |
| `schematic_set_netset_property(instance, property, net)` | `dbReplaceProp` | 设置继承连接的覆写属性（netSet） |
