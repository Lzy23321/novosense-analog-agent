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

- 画布不会自动同步到 Virtuoso。查连接用 `virtuoso_list_instances` / `virtuoso_check_connection`。
- 高级动作的参数按 `action` 查 `canvas_describe`。
- **视觉检查**：`canvas_export(format="svg", outputPath="circuit.svg")` 后直接调用 `capture_screenshot(source="svg", svg_path=导出返回的路径)` 检查遮挡、走线与标注，不用 bash 转图或启动浏览器。截图不能代替连通性检查。

## 2. 标准 3 步高效绘图法

1. **连接画布并确认目标实例**
   - 先调 `canvas_status` 看 `data.editors`。无画布时用 `canvas_open`；只有一张且目标明确时直接选它。
   - **有 2 张及以上画布或目标不明确时**，必须用 `ask_user_question` 展示按钮：文件名 `fileName` / 工程名 `projectTitle`（都缺失则「未命名画布」），附位置 `surface`（sidebar 侧栏、main 主页面、tab 独立标签页）和 `partCount`，例如「bandgap_core.icproj.json（侧栏，12 个器件）」。数量为 null 时省略，不写成 0；重名加序号，不用原始 UUID 当标题。
   - **始终附加「新建一张空白画布」**，选中后调用 `canvas_open(createNew: true)`，不传旧 ID。选择已有画布则用对应的 `editorInstanceId` 调 `canvas_open`；后续 `canvas_read`、`canvas_edit`、`canvas_export` 均带该 `editorInstanceId`。遇到 `PAIRING_REQUIRED` 等待连接并重新查状态，切勿重复新建。
   - 配对后先用 `canvas_read(operation="get_context")` 确认当前电路。

2. **按需批量放置与连线（典型小电路 2 次 `canvas_edit` 完成）**
   - 首次 `canvas_edit(operation="apply_actions", input={"actions": [...]})` 批量放置器件、供电和端口，指定唯一 `id` 和网格坐标 `position`。大图可按模块分批。
   - **如需对齐或核对引脚坐标**：调一次 `canvas_read(operation="inspect", input={"target":{"kind":"pins","instanceIds":[...]}})`。
   - **第 2 次 `canvas_edit(operation="apply_actions")`** 把全部 `connect` 连线、`add-power-rail`、`set-port-direction`、`set-property` 打包提交。

3. **结构校验与交付**
   - 调 `canvas_read(operation="verify")` 检查 ERC/悬空引脚，再按需调 `canvas_read(operation="inspect", input={"target":{"kind":"connectivity"}})` 确认关键网络（如下例的 `IN`、`OUT`、`VDD`、`0`）连通正确。
   - 如需导出 SVG 或 SPICE/Spectre 网表，调 `canvas_export(format="svg"|"spice"|"spectre"|"eda-source"|"eda-source-v3", outputPath="<工作区相对路径>")`；仅读取网表文本可调 `canvas_read(operation="netlist_code", input={"action":"read","format":"spectre"})`。

## 3. 常用符号与实测批量模板（CMOS 反相器示例）

**最常用内置 `symbol` 名与引脚**（注意地符号叫 `ground`，不是 `gnd`）：
- 有源器件：`nmos` `[D,G,S,B]`、`pmos` `[D,G,S,B]`、`npn` `[C,B,E]`、`pnp` `[C,B,E]`、`diode` `[A,K]`、`opamp` `[IN+,IN-,OUT,VDD,VSS]`、`comparator` `[IN+,IN-,OUT,VDD,VSS]`
- 无源器件：`resistor` `[1,2]`、`capacitor` `[1,2]`、`inductor` `[1,2]`
- 电源、地与端口：`ground` `[0]`、`named-ground` `[P]`、`vdd-port` `[P]`、`port` `[P]`、`voltage-source` `[+,-]`、`current-source` `[+,-]`、`pulse-voltage-source` `[+,-]`

**放置时区分 `id` 和 `reference`**。后续连线用实例 `id` 定位。`reference` 的含义随符号变化。

- MOS、电阻等普通器件用它指定唯一位号，省略时由编辑器分配。
- `port` 和 `port-filled` 必须用它指定端口名，如 `IN`。`vdd-port` 和 `named-ground` 可用它指定供电网名，如 `AVDD` 和 `VSSA`，省略时分别默认 `VDD` 和 `VSS`。
- `ground` 接全局地 `0`，**省略 `reference`**。即使实例 `id` 是 `GND1`，连线时引脚仍写 `"0"`。需要有名字的地端口时用 `named-ground` 的 `P` 脚。

以下两段分别作为两次 `canvas_edit(operation="apply_actions")` 的 `input`，在 Analog Canvas 0.9.2（`660e36cb`）空白工程中回放验证。

**第 1 次批量放置器件**
```json
{
  "actions": [
    {"kind":"place-component", "symbol":"pmos", "id":"MP1", "reference":"MP1", "position":{"x":360, "y":200}},
    {"kind":"place-component", "symbol":"nmos", "id":"MN1", "reference":"MN1", "position":{"x":360, "y":320}},
    {"kind":"place-component", "symbol":"vdd-port", "id":"VDD1", "reference":"VDD", "position":{"x":360, "y":120}},
    {"kind":"place-component", "symbol":"ground", "id":"GND1", "position":{"x":360, "y":400}},
    {"kind":"place-component", "symbol":"port", "id":"PIN_IN", "reference":"IN", "position":{"x":220, "y":260}},
    {"kind":"place-component", "symbol":"port", "id":"PIN_OUT", "reference":"OUT", "position":{"x":500, "y":260}}
  ]
}
```

**第 2 次批量连线、设置端口方向与 MOS 宽长**

内置 MOS 已有小写参数 `w`、`l`。用 `set-property` 更新时沿用原键名，写成 `W`、`L` 会与已有参数重名，导致整批回滚。
```json
{
  "actions": [
    {"kind":"connect", "from":{"kind":"pin", "instance":{"kind":"instance", "id":"VDD1"}, "pin":"P"}, "to":{"kind":"pin", "instance":{"kind":"instance", "id":"MP1"}, "pin":"S"}},
    {"kind":"connect", "from":{"kind":"pin", "instance":{"kind":"instance", "id":"MP1"}, "pin":"B"}, "to":{"kind":"pin", "instance":{"kind":"instance", "id":"MP1"}, "pin":"S"}},
    {"kind":"connect", "from":{"kind":"pin", "instance":{"kind":"instance", "id":"MP1"}, "pin":"D"}, "to":{"kind":"pin", "instance":{"kind":"instance", "id":"MN1"}, "pin":"D"}},
    {"kind":"connect", "from":{"kind":"pin", "instance":{"kind":"instance", "id":"MN1"}, "pin":"S"}, "to":{"kind":"pin", "instance":{"kind":"instance", "id":"GND1"}, "pin":"0"}},
    {"kind":"connect", "from":{"kind":"pin", "instance":{"kind":"instance", "id":"MN1"}, "pin":"B"}, "to":{"kind":"pin", "instance":{"kind":"instance", "id":"MN1"}, "pin":"S"}},
    {"kind":"connect", "from":{"kind":"pin", "instance":{"kind":"instance", "id":"PIN_IN"}, "pin":"P"}, "to":{"kind":"pin", "instance":{"kind":"instance", "id":"MP1"}, "pin":"G"}},
    {"kind":"connect", "from":{"kind":"pin", "instance":{"kind":"instance", "id":"MP1"}, "pin":"G"}, "to":{"kind":"pin", "instance":{"kind":"instance", "id":"MN1"}, "pin":"G"}},
    {"kind":"connect", "from":{"kind":"pin", "instance":{"kind":"instance", "id":"MP1"}, "pin":"D"}, "to":{"kind":"pin", "instance":{"kind":"instance", "id":"PIN_OUT"}, "pin":"P"}},
    {"kind":"set-port-direction", "target":{"kind":"port-name", "name":"IN"}, "direction":"input"},
    {"kind":"set-port-direction", "target":{"kind":"port-name", "name":"OUT"}, "direction":"output"},
    {"kind":"set-property", "target":{"kind":"instance", "id":"MP1"}, "set":{"w":"2u", "l":"180n"}},
    {"kind":"set-property", "target":{"kind":"instance", "id":"MN1"}, "set":{"w":"1u", "l":"180n"}}
  ]
}
```

回读时核对两管栅极接 `IN`、漏极接 `OUT`，MP1 的源极和体端接 `VDD`，MN1 的源极和体端接 `0`。本例只设置拓扑和尺寸，未绑定 MOS 模型。空白工程会报告 `MISSING_MODEL_TARGET`，导出 SPICE / Spectre 网表前需按目标工艺补齐模型并重新验证。

## 4. 深入参考（按需读取）

| 遇到什么问题再读 | 文件 |
|---|---|
| 更多内置符号（全差分运放、逻辑门、开关、传感器）、高级动作字段与网表导出参数 | [references/actions-and-symbols.md](references/actions-and-symbols.md) |
