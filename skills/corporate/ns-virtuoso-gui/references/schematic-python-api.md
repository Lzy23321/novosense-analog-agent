# Schematic Python API

基于 SKILL 的 Cadence Virtuoso 原理图编辑 Python 封装（本机直接用 `python3` 调用）。

**包名：** `virtuoso_bridge.virtuoso.schematic`

```python
from virtuoso_bridge import VirtuosoClient

client = VirtuosoClient.from_registry(instance_id="<instance_id>")  # 沙盒读不到注册表时用 VirtuosoClient.local(port=port)
# 通过 client.schematic 访问 SchematicOps
```

## SchematicEditor（上下文管理器）

负责收集 SKILL 命令，在 `__exit__` 时批量执行，随后自动运行 `schCheck` 与 `dbSave`。

> **两条硬红线**：① **接地必须实例化 `analogLib/gnd`**（连到全局 `gnd!`），禁止仅把普通线网命名为 `"0"` 当地（网表器会重命名为浮空网络 `_net0`）；② 用 `create()` 重建/覆盖原理图会清空器件参数，务必一并重设全部电源/无源器件参数再保存。

```python
from virtuoso_bridge.virtuoso.schematic import (
    schematic_create_inst_by_master_name as inst,
    schematic_create_pin as pin,
    schematic_create_wire_between_instance_terms as wire,
)

with client.schematic.create(lib, cell) as sch:
    sch.add(inst("analogLib", "vdc", "symbol", "V0", 0, 0, "R0"))
    sch.add(wire("V0", "PLUS", "R0", "PLUS"))
    sch.add(pin("OUT", 3.0, 0.5, "R0", direction="output"))
    sch.add_net_label_to_transistor("M0", drain_net="OUT", gate_net="IN",
        source_net="VSS", body_net="VSS")
    # 退出上下文时自动执行 schCheck + dbSave
```

### SchematicEditor 方法

| 方法 | 说明 |
|------|------|
| `add(skill_cmd)` | 将任意 SKILL 命令字符串（由 ops 函数生成）加入待执行队列 |
| `add_net_label_to_transistor(inst, drain_net, gate_net, source_net, body_net)` | 为 MOS 管的 D/G/S/B 端口拉出短线并标注网络名 |

### 显式指定打开模式

使用 `client.schematic.create(lib, cell)` 创建全新原理图或明确覆盖已有原理图；使用 `client.schematic.modify(lib, cell)` 在现有原理图上追加改动而不清空原内容。旧版 `edit()` 方法已弃用，目前默认采用安全的追加模式。

通过同一个绑定在客户端上的 API 读取原理图：

```python
data = client.schematic.read(lib, cell, include_positions=False)
```

### 检查参数证据（Parameter Evidence）

当某个器件没有显式写入尺寸属性时，可以在同一次读取中对比其存储的实例属性与实例 CDF 返回的值：

```python
data = client.schematic.read(lib, cell, include_param_evidence=True)
for inst in data["instances"]:
    evidence = inst["param_evidence"]
    print(inst["name"], evidence["stored"], evidence["cdf"])
```

`stored` 包含显式存储的实例属性集合（property bag）；`cdf` 包含实例 CDF 的参数值，若无法获取实例 CDF 则为 `None`，若 CDF 可用但参数为零则返回 `{}`。属性缺失与属性存在但值为 `None`（对应 SKILL 的 `nil`）是不同的概念。字符串和列表会被解码，`t` 会转为 `True`，其他原子类型保持文本形式。

参数证据功能为按需开启（opt-in）、不做过滤，且包含精简版 `params` 字典中省略的空值和超长值。`param_filters` 仍然仅作用于 `params`。读取参数证据不会触发任何参数回调（callback），也不会求值 `iPar`/`pPar` 表达式。没有对应显式属性的 CDF 值仅说明 CDF 返回了什么；其真实来源及最终网表（netlist）中的值需另行确认。

### 实机提示：PDK CDF `formInitProc` 与派生参数刷新

SMIC18 等部分工艺库的器件 CDF 定义了 `formInitProc`（如 `PasCdfFormInit`）。如果只修改了 `w`/`l`/`nf`/`m` 等主参数而未先执行表单初始化，部分 PDK 回调可能跳过或漏刷 `as`/`ad`/`ps`/`pd`/`nrs`/`nrd` 等派生寄生字段，导致回读与出网表仍残留旧值。

- 修改器件尺寸后，务必通过 `include_param_evidence=True` 或直接回读实例 CDF 核对派生参数是否同步更新；
- 若在原生 SKILL 中手动改参数，需按 [schematic-skill-api.md](schematic-skill-api.md) 先触发 `formInitProc` 再依次触发参数回调；
- 若仅需从零获取单管或若干器件的真实 PDK 寄生网表行用于仿真，优先直接调用 `pdk_netlist_gen`。

### 结构化 Check & Save 诊断

当自动化流程需要针对某个指定 cellview 获取精确诊断，而不满足于泛化的批处理结果或 CIW 既有内容时，请使用 `check_and_save()`：

```python
report = client.schematic.check_and_save(
    lib,
    cell,
    capture_screenshot=True,  # 可选的低保真辅助证据
    screenshot_output="output/check-save.png",
)

if not report.ok:
    for diagnostic in report.diagnostics:
        print(diagnostic.severity, diagnostic.code, diagnostic.message)
```

`report` 包含具有权威性的 `schCheck` 错误/警告计数、`dbSave` 是否成功、本次运行的结构化消息、原始 check/save 日志片段、模态窗口（modal window）元数据，以及可选的 CIW 截图路径。状态（status）为以下之一：`saved`、`check_failed`、`save_failed`、`blocked`、`timeout`、`operation_error` 或 `protocol_error`。

Cadence 公开的 `schCheck(cv)` API 只返回错误/警告数量，不返回具体消息文本。在支持 `hiGetLogFileName()` 和 `hiFlushLogFile()` 的版本上，bridge 仅捕获本次 check 和 save 期间追加写入 `CDS.log` 的字节，绝不会误把历史 CIW 记录归类进来。该路径已在 IC6.1.8 上验证，且使用的都是沿用多年、在更新版本 Virtuoso 中同样存在的公开 API。如果日志捕获不可用，或某些 PDK 检查器绕过了 `CDS.log`，计数依然是权威依据，同时报告会注明逐条消息文本不可用。`check_log_lines`/`save_log_lines` 保留带 `CDS.log` 流标记（`\o `、`\w `、`\e `）的原始行；结构化诊断消息会去掉该标记，且不带严重级别关键词的 `\w`/`\e` 行也会被计为警告/错误。

如果有模态弹窗阻塞了 SKILL 事件循环，该调用会上报 `blocked`，并通过只读 X11 探测列出该弹窗信息，不会擅自关闭弹窗。由于 `client.screenshot()` 同样走被阻塞的 SKILL 通道，在此状态下会刻意跳过截图捕获；请借助弹窗标题或窗口 ID 进行恢复处理。任何 OCR 输出都不会被当作权威诊断结果。

## 网表导入与导出（Netlist import and export）

`client.schematic.export_netlist()` 会调用 Virtuoso 生成全新的网表目录包，复制到指定的本机输出目录，并校验 `input.scs` 是否存在。`client.schematic.import_netlist()` 会运行 `spiceIn`，并将导入的网表视图转换为原理图。两条路径都返回结构化结果对象；请检查其中的状态和诊断信息，不要直接假定生成的目录或 cellview 必然有效。

```python
exported = client.schematic.export_netlist(
    "demoLib", "tb_amp", "artifacts/tb_amp_netlist", simulator="spectre"
)

imported = client.schematic.import_netlist(
    "demoLib", "imported_amp", "artifacts/amp.scs", language="Spectre",
    overwrite=False,
)
```

导出不会使用用户的 ADE 工程目录（默认 `~/simulation`）：它会在 `/tmp` 下新建一个权限为 `0700` 的私有临时目录执行出网表操作，并在导出完成后自动清理该目录，因此成功返回结果中的临时 `source_file` 和 `source_dir` 路径已不再存在。若执行失败，该目录会被保留，且路径会附在错误信息中。传入 `run_dir=`（本机绝对路径）即可保留该网表包；结果中的 `run_dir` 字段会记录实际使用的目录。

`cell` 参数指定要导入的子电路名（对应 `spiceIn` 的 import sub-circuit），因此必须与网表中的 `subckt` / `.SUBCKT` 名称一致；单次调用只转换一个子电路，所以层次化电路请按**自底向上（leaf-first）**的顺序逐级导入。若不传 `dev_map_file`，默认的器件映射会把 `resistor`/`capacitor`/`inductor` 原语映射到 `analogLib` 的 `res`/`cap`/`ind`；如果传入了自定义映射文件，则会替换默认映射（PDK 器件请务必提供映射文件）。

当 `overwrite=True` 时，如果目标原理图正处于可编辑打开状态（例如在某个窗口中打开编辑），导入会在运行 `spiceIn` 之前直接拒绝：Virtuoso 无法覆盖写入正在编辑中的 cellview。请先关闭对应窗口；只读方式打开不会阻塞导入。

默认情况下，`spiceIn` 会在 `/tmp` 下新建一个 `0700` 权限的私有目录运行，并在导入成功后删除，因此成功结果中的 `spiceIn` 路径已不再存在。失败时目录会保留并在错误中给出路径。传入 `run_dir=` 可保留中间文件，此时目录生命周期由调用方自行管理。

关于网表格式、`si -batch` 批量出网表及 `spiceIn` 的限制，请参阅 [netlist.md](netlist.md)。

## 底层 SKILL 构建函数

`schematic/ops.py` —— 仅拼接生成 SKILL 字符串而不直接执行，供 `SchematicOps` 和 `SchematicEditor` 内部调用。

| 函数 | 生成的 SKILL |
|------|--------------|
| `schematic_create_inst(master_expr, name, x, y, orient)` | `dbCreateInst(cv master ...)` |
| `schematic_create_inst_by_master_name(lib, cell, view, name, x, y, orient)` | `dbOpenCellViewByType` + `dbCreateInst` |
| `schematic_create_wire(points)` | `schCreateWire(cv "route" "full" ...)` |
| `schematic_create_wire_label(x, y, text, just, rot)` | `schCreateWireLabel(cv ...)` |
| `schematic_create_pin(name, x, y, orient)` | `schCreatePin(cv ...)` |
| `schematic_create_pin_at_instance_term(inst, term, pin)` | 查询端口中心坐标 + `schCreatePin` |
| `schematic_create_wire_between_instance_terms(from_inst, from_term, to_inst, to_term)` | 查询端口中心坐标 + `schCreateWire` |
| `schematic_label_instance_term(inst, term, net)` | 端口中心坐标 + MOS 感知短线 + `schCreateWireLabel` |
| `schematic_check()` | `schCheck(cv)` |

## 端口感知辅助函数（Terminal-aware helpers）

`add_wire_between_instance_terms` 与 `add_net_label_to_instance_term` 直接从数据库解析引脚坐标，无需手动猜坐标。

`add_net_label_to_transistor` 具备 MOS 管方向感知能力：它知道漏极/源极（drain/source）分别朝上/朝下（PMOS 相反），栅极（gate）朝左，衬底（body）朝右，且短线方向会自动适配晶体管的旋转与镜像朝向。

端口名匹配不区分大小写（`D` 或 `d` 均可）。衬底标签会匹配 `B`、`BULK`、`BODY` 或 `SUB` 端口；若符号本身没有衬底端口（例如衬底由模型隐式决定的三端器件），则自动跳过。若 PDK 使用了其他衬底端口名，可传入 `terminal_names={"B": "sx"}`。`schematic_label_instance_term` 采用相同的名称匹配逻辑，且在报错时会列出该 master 符号的所有可用端口名。

如需使用 `SchematicPlanner` 做确定性约束布局（网格、差分对对称、回读校验），请读 [schematic-planner.md](schematic-planner.md)。
