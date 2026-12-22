---
name: ns-analog-canvas
description: 模拟电路画布（Analog Canvas）默认绘图技能：只要用户提到 Analog Canvas、电路画布、在网页/侧栏画电路图或拓扑、编辑或导出 .icproj.json / SVG / 网表，在调用 canvas_open、canvas_edit 或 canvas_describe 之前都先读本技能。提供标准 3 步批量绘图流程、常用符号与动作模板、连通性验收与避坑；操作 Cadence Virtuoso GUI 请改用 ns-virtuoso-gui。
metadata:
  title: 模拟电路画布绘制与检查
  category: eda-tool
  tier: core
---
# 模拟电路画布绘制与检查

Analog Canvas 是 DSH 的离线原理图编辑器。会话画布保存在工作区的 `.analog-canvas` 或用户选择的文件中。左侧主页面可独立作图，默认目录为 `~/AnalogCanvas`；聊天工具只访问本会话画布，不能跨会话接管独立工作台。

## 1. 边界与防走弯路

- **与 Virtuoso 互相独立**：Analog Canvas 画布目前**不会**自动同步到 Cadence Virtuoso 设计库。用户问「有没有连到 Virtuoso」时，直接用 `virtuoso_list_instances` / `virtuoso_check_connection` 一步回答即可，不要去翻 Virtuoso 设计库或 `.analog-canvas` 目录自证。
- **不要盲猜 Schema，也不要用 `bash` 翻底座源码**：下面已给出最常用动作的实测格式；仅遇到本技能未覆盖的高级动作（如自定义子电路、电感耦合）时，再按 `action` 精准查一次 `canvas_describe`。
- **视觉检查**：`canvas_export(format="svg", outputPath="circuit.svg")` 后直接调用 `capture_screenshot(source="svg", svg_path=导出返回的路径)` 检查遮挡、走线与标注，不用 bash 转图或启动浏览器。截图不能代替连通性检查。

## 2. 标准 3 步高效绘图法

1. **连接画布并确认目标实例**
   - 先调 `canvas_status` 看 `data.editors`。无画布时用 `canvas_open`；只有一张且目标明确时直接选它。
   - **有 2 张及以上画布或目标不明确时**，必须用 `ask_user_question` 展示按钮：文件名 `fileName` / 工程名 `projectTitle`（都缺失则「未命名画布」），附位置 `surface`（sidebar 侧栏、main 主页面、tab 独立标签页）和 `partCount`，例如「bandgap_core.icproj.json（侧栏，12 个器件）」。数量为 null 时省略，不写成 0；重名加序号，不用原始 UUID 当标题。
   - **始终附加「新建一张空白画布」**，选中后调用 `canvas_open(createNew: true)`，不传旧 ID。选择已有画布则用对应的 `editorInstanceId` 调 `canvas_open`；后续 `canvas_read`、`canvas_edit`、`canvas_export` 均带该 `editorInstanceId`。遇到 `PAIRING_REQUIRED` 等待连接并重新查状态，切勿重复新建。
   - 配对后先用 `canvas_read(operation="get_context")` 确认当前电路。

2. **按需批量放置与连线（典型小电路 2 次 `canvas_edit` 完成）**
   - **第 1 次 `canvas_edit(operation="apply_actions", input={"actions": [...]})`** 把全部器件、电源/地符号和端口打包放进同一个 `actions` 数组（为每个器件指定清晰的 `id` 和网格坐标 `position`）；大型复杂电路可按子模块分批（每批 5～15 个动作），兼顾省 Token 与容错。
   - **如需对齐或核对引脚坐标**：调一次 `canvas_read(operation="inspect", input={"target":{"kind":"pins","instanceIds":[...]}})`。
   - **第 2 次 `canvas_edit(operation="apply_actions")`** 把全部 `connect` 连线、`add-power-rail`、`set-port-direction`、`set-property` 打包提交。

3. **结构校验与交付**
   - 调 `canvas_read(operation="verify")` 检查 ERC/悬空引脚，再按需调 `canvas_read(operation="inspect", input={"target":{"kind":"connectivity"}})` 确认关键网络（如 `IN`、`OUT`、`VDD`、`GND`）连通正确。
   - 如需导出 SVG 或 SPICE/Spectre 网表，调 `canvas_export(format="svg"|"spice"|"spectre"|"eda-source", outputPath="<工作区相对路径>")`；仅读取网表文本可调 `canvas_read(operation="netlist_code", input={"action":"read","format":"spectre"})`。

## 3. 常用符号与实测批量模板（CMOS 反相器示例）

**最常用内置 `symbol` 名与引脚**（注意地符号叫 `ground`，不是 `gnd`）：
- 有源器件：`nmos` `[D,G,S,B]`、`pmos` `[D,G,S,B]`、`npn` `[C,B,E]`、`pnp` `[C,B,E]`、`diode` `[A,K]`、`opamp` `[IN+,IN-,OUT,VDD,VSS]`、`comparator` `[IN+,IN-,OUT,VDD,VSS]`
- 无源器件：`resistor` `[1,2]`、`capacitor` `[1,2]`、`inductor` `[1,2]`
- 电源、地与端口：`ground` `[0]`、`named-ground` `[P]`、`vdd-port` `[P]`、`port` `[P]`、`voltage-source` `[+,-]`、`current-source` `[+,-]`、`pulse-voltage-source` `[+,-]`

**第 1 次批量放置器件（`canvas_edit`，`operation: "apply_actions"`）**：
```json
{
  "actions": [
    { "kind": "place-component", "symbol": "pmos", "id": "MP1", "reference": "MP1", "position": { "x": 360, "y": 200 } },
    { "kind": "place-component", "symbol": "nmos", "id": "MN1", "reference": "MN1", "position": { "x": 360, "y": 320 } },
    { "kind": "place-component", "symbol": "vdd-port", "id": "VDD1", "reference": "VDD", "position": { "x": 360, "y": 120 } },
    { "kind": "place-component", "symbol": "ground", "id": "GND1", "position": { "x": 360, "y": 400 } },
    { "kind": "place-component", "symbol": "port", "id": "PIN_IN", "reference": "IN", "position": { "x": 220, "y": 260 } },
    { "kind": "place-component", "symbol": "port", "id": "PIN_OUT", "reference": "OUT", "position": { "x": 500, "y": 260 } }
  ]
}
```

**第 2 次批量连线与设属性（`canvas_edit`，`operation: "apply_actions"`）**：
```json
{
  "actions": [
    { "kind": "connect", "from": { "kind": "pin", "instance": { "kind": "instance", "id": "VDD1" }, "pin": "P" }, "to": { "kind": "pin", "instance": { "kind": "instance", "id": "MP1" }, "pin": "S" } },
    { "kind": "connect", "from": { "kind": "pin", "instance": { "kind": "instance", "id": "MP1" }, "pin": "B" }, "to": { "kind": "pin", "instance": { "kind": "instance", "id": "MP1" }, "pin": "S" } },
    { "kind": "connect", "from": { "kind": "pin", "instance": { "kind": "instance", "id": "MP1" }, "pin": "D" }, "to": { "kind": "pin", "instance": { "kind": "instance", "id": "MN1" }, "pin": "D" } },
    { "kind": "connect", "from": { "kind": "pin", "instance": { "kind": "instance", "id": "MN1" }, "pin": "S" }, "to": { "kind": "pin", "instance": { "kind": "instance", "id": "GND1" }, "pin": "0" } },
    { "kind": "connect", "from": { "kind": "pin", "instance": { "kind": "instance", "id": "MN1" }, "pin": "B" }, "to": { "kind": "pin", "instance": { "kind": "instance", "id": "MN1" }, "pin": "S" } },
    { "kind": "connect", "from": { "kind": "pin", "instance": { "kind": "instance", "id": "PIN_IN" }, "pin": "P" }, "to": { "kind": "pin", "instance": { "kind": "instance", "id": "MP1" }, "pin": "G" } },
    { "kind": "connect", "from": { "kind": "pin", "instance": { "kind": "instance", "id": "MP1" }, "pin": "G" }, "to": { "kind": "pin", "instance": { "kind": "instance", "id": "MN1" }, "pin": "G" } },
    { "kind": "connect", "from": { "kind": "pin", "instance": { "kind": "instance", "id": "MP1" }, "pin": "D" }, "to": { "kind": "pin", "instance": { "kind": "instance", "id": "PIN_OUT" }, "pin": "P" } },
    { "kind": "set-port-direction", "target": { "kind": "port-name", "name": "IN" }, "direction": "input" },
    { "kind": "set-port-direction", "target": { "kind": "port-name", "name": "OUT" }, "direction": "output" },
    { "kind": "set-property", "target": { "kind": "instance", "id": "MP1" }, "set": { "W": "2u", "L": "180n" } },
    { "kind": "set-property", "target": { "kind": "instance", "id": "MN1" }, "set": { "W": "1u", "L": "180n" } }
  ]
}
```

## 4. 深入参考（按需读取）

| 遇到什么问题再读 | 文件 |
|---|---|
| 更多内置符号（全差分运放、逻辑门、开关、传感器）、高级动作字段与网表导出参数 | [references/actions-and-symbols.md](references/actions-and-symbols.md) |
