# 原理图 SKILL 参考（Schematic SKILL API）

## 编辑模式

```python
from virtuoso_bridge.virtuoso.schematic import (
    schematic_create_inst_by_master_name as inst,
    schematic_create_pin as pin,
    schematic_create_wire_between_instance_terms as wire,
    schematic_label_instance_term as label,
)

with client.schematic.create(lib, cell) as sch:
    sch.add(inst("analogLib", "vdc", "symbol", "V0", 0, 0, "R0"))
    sch.add(inst("analogLib", "gnd", "symbol", "GND0", 0, -0.5, "R0"))
    sch.add(wire("V0", "MINUS", "GND0", "gnd!"))
    sch.add(label("V0", "PLUS", "VDD"))
    sch.add(pin("VDD", 0, 1.0, "R0", direction="inputOutput"))
    sch.add_net_label_to_transistor("M0", drain_net="OUT", gate_net="IN",
        source_net="VSS", body_net="VSS")
```

`sch.add(skill_cmd)` 将 SKILL 命令加入队列；退出上下文时自动执行 `schCheck` + `dbSave`。随后编辑器会关闭它打开的 cellview 以释放编辑锁；若某个图形窗口正在显示同一 cellview，则该视图会保持打开，且保存失败的 cellview 也会保持打开状态。向 `create()`/`modify()` 传入 `keep_open=True` 可强制保持打开。

## CDF 参数设置

在修改参数之前，务必先读取实际器件的 CDF。不同 PDK 的可编辑参数名与回调（callback）依赖关系各不相同；示例里的 `nf`/`fingers` 映射并不是放之四海而皆准的通用契约。对于受支持的 PDK 器件，请使用 `set_instance_params`，它会自动处理 `schHiReplace` 以及对应的 CDF 回调：

```python
from virtuoso_bridge.virtuoso.schematic.params import set_instance_params

set_instance_params(client, "MP0", w="500n", l="30n", nf="4", m="2")
```

它会先读取该实例的 CDF，并在做任何修改前拒绝未知参数名。简写参数会映射到第一个存在且可编辑的候选字段：`nf` → `nf` 或 `fingers`，`m` → `m` 或 `simM`，`wf`（单指宽，finger width）→ 仅映射 `Wfg`。`w` 对应工艺库自身的 `w` 参数：在某些 PDK 中表示总宽，在另一些 PDK 中表示单指宽，因此出网表前请检查其 CDF 提示文字，并回读总宽等派生参数（derived values）进行确认。

如果直接使用原生 SKILL 修改参数，请按 PDK 文档规定的顺序触发相应的变更参数回调，然后回读派生参数并在出网表前执行 check/save。仅修改存储属性（stored property）可能会导致派生参数停留在旧值。

> **关键提示（`formInitProc` 先于参数回调）**：SMIC18 等部分 PDK 的器件 CDF 注册了 `formInitProc`（例如 `PasCdfFormInit`）。在原生 SKILL 中直接改实例 CDF 参数时，**必须先检查并调用 `cdfgData~>formInitProc`**（传入当前 `cdfgData` 完成内部状态与表单上下文初始化），然后再依次调用变更参数的 `callback`；否则 `as`/`ad`/`ps`/`pd` 等派生寄生参数可能漏刷或沿用旧值。改完后务必回读派生字段确认，再执行 `schCheck` 与 `dbSave`。若仅需从零获取单管或若干器件的真实 PDK 寄生网表行，也可直接使用 `pdk_netlist_gen`。

对于 `analogLib` 器件，可以直接访问并修改 CDF：

```python
client.execute_skill(
    'cdfFindParamByName(cdfGetInstCDF('
    'car(setof(i geGetEditCellView()~>instances i~>name == "R0")))'
    ' "r")~>value = "1k"')
client.execute_skill('dbSave(geGetEditCellView())')
```

## 读取摆放位置

```python
from virtuoso_bridge.virtuoso.schematic.reader import read_placement

p = read_placement(client, "myLib", "myCell")
for i in p["instances"]:
    print(i["name"], i["xy"], i["orient"])
```

## 实用提示

- 给 MOS 管的 D/G/S/B 打标签优先用 `add_net_label_to_transistor` —— 自动识别短线方向；端口名不区分大小写，缺少衬底端口时自动跳过
- 优先使用 `schematic_label_instance_term` / `schematic_create_wire_between_instance_terms`，不要硬猜坐标
- **原理图改动后 Check & Save**：在已授权的编辑流程执行 `schCheck` + `dbSave`，避免出网表时弹出阻塞窗口。只运行 Maestro 时核对设计状态，不擅自保存用户修改。
- **原理图应在 GUI 中保持打开**，以便 Maestro 正确引用

## 另请参阅

- [schematic-python-api.md](schematic-python-api.md) —— Python API 参考文档
