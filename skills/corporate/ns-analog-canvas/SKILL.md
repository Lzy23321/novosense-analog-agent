---
name: ns-analog-canvas
description: 模拟电路画布（Analog Canvas）默认绘图技能：只要用户提到 Analog Canvas、电路画布、在网页/侧栏画电路图或拓扑、编辑或导出 .icproj.json / SVG / 网表，或需要多画布并行与子助手协同绘制，在调用 canvas_open、canvas_edit 或 canvas_describe 之前都先读本技能。提供标准 3 步批量绘图流程、子助手协作规范、常用符号与动作模板、连通性验收与避坑；操作 Cadence Virtuoso GUI 请改用 ns-virtuoso-gui。
metadata:
  title: 模拟电路画布绘制与检查
  category: eda-tool
  tier: core
---
# 模拟电路画布绘制与检查

Analog Canvas 是 DSH 的离线原理图编辑器。会话画布保存在工作区的 `.analog-canvas` 或用户选择的文件中；左侧主页面可独立作图（默认 `~/AnalogCanvas`），聊天工具只访问本会话画布，不跨会话接管独立工作台。

## 1. 边界与防走弯路

- 画布不同步到 Virtuoso；查连接用 `virtuoso_list_instances` / `virtuoso_check_connection`。
- 高级动作参数按 `action` 查 `canvas_describe`。
- **视觉检查**：导出 `svg` 后直接调 `capture_screenshot(source="svg", svg_path=...)` 查遮挡与标注，不用 bash 转图或启浏览器；截图不代替连通性检查。

## 2. 标准 3 步高效绘图法

1. **连接画布并确认目标实例**
   - 先调 `canvas_status` 看 `data.editors`。无画布时用 `canvas_open`；只有一张且目标明确时直接选它。
   - **主会话有 2 张及以上画布或目标不明时**，用 `ask_user_question` 展示选项：`fileName`/`projectTitle`（缺失写「未命名画布」），附 `surface`（侧栏/主页面/独立标签页）与非空 `partCount`，重名加序号、不用 UUID，并**始终附「新建一张空白画布」**（选中调 `canvas_open(createNew: true)`）。
   - 选定画布后带 `editorInstanceId` 调 `canvas_open`/`canvas_read`/`canvas_edit`/`canvas_export`；遇 `PAIRING_REQUIRED` 等待配对，配对后先 `canvas_read(operation="get_context")`。

2. **按需批量放置与连线（小电路通常 2 次 `canvas_edit`）**
   - 第 1 次 `canvas_edit(operation="apply_actions", input={"actions":[...]})` 批量放器件、供电和端口，指定唯一 `id` 与网格 `position`；中等以上电路或照图/网表翻画时，先读 [references/circuit-style-knowledge.md](references/circuit-style-knowledge.md) 按标准节距与经典拓扑排版，大图按模块分批。
   - 需核对引脚坐标时调一次 `canvas_read(operation="inspect", input={"target":{"kind":"pins","instanceIds":[...]}})`。
   - 第 2 次 `canvas_edit(operation="apply_actions")` 打包提交 `connect`、`add-power-rail`、`set-port-direction`、`set-property`。

3. **结构校验与交付**
   - 调 `canvas_read(operation="verify")` 查 ERC/悬空引脚，再调 `canvas_read(operation="inspect", input={"target":{"kind":"connectivity"}})` 核对关键网络连通性。
   - 导出调 `canvas_export(format="svg"|"spice"|"spectre"|"eda-source"|"eda-source-v3", outputPath="<相对路径>")`（含总线/向量信号用 `eda-source-v3`）；仅读网表调 `canvas_read(operation="netlist_code", input={"action":"read","format":"spectre"})`。

## 3. 常用符号与实测批量模板（CMOS 反相器示例）

**最常用内置 `symbol` 名与引脚**（地符号叫 `ground`，不是 `gnd`）：
- 有源：`nmos` `[D,G,S,B]`、`pmos` `[D,G,S,B]`、`npn` `[C,B,E]`、`pnp` `[C,B,E]`、`diode` `[A,K]`、`opamp` `[IN+,IN-,OUT,VDD,VSS]`、`comparator` `[IN+,IN-,OUT,VDD,VSS]`
- 无源：`resistor` `[1,2]`、`capacitor` `[1,2]`、`inductor` `[1,2]`
- 电源/地/端口：`ground` `[0]`、`named-ground` `[P]`、`vdd-port` `[P]`、`port` `[P]`、`voltage-source` `[+,-]`、`current-source` `[+,-]`、`pulse-voltage-source` `[+,-]`

**区分 `id` 与 `reference`**（连线用实例 `id`）：
- 普通器件用 `reference` 指定位号（可省）；`port` / `port-filled` 必写端口名；`vdd-port` / `named-ground` 可写网名（默认 `VDD`/`VSS`）。
- `ground` 接全局地 `0`，**省略 `reference`**，连线引脚写 `"0"`；需命名地端口用 `named-ground` 的 `P` 脚。

以下两段作为两次 `canvas_edit(operation="apply_actions")` 的 `input`（Analog Canvas 0.9.2 `660e36cb` 实测）：

**第 1 次批量放置器件**
```json
{
  "actions": [
    {"kind":"place-component","symbol":"pmos","id":"MP1","reference":"MP1","position":{"x":360,"y":200}},
    {"kind":"place-component","symbol":"nmos","id":"MN1","reference":"MN1","position":{"x":360,"y":320}},
    {"kind":"place-component","symbol":"vdd-port","id":"VDD1","reference":"VDD","position":{"x":360,"y":120}},
    {"kind":"place-component","symbol":"ground","id":"GND1","position":{"x":360,"y":400}},
    {"kind":"place-component","symbol":"port","id":"PIN_IN","reference":"IN","position":{"x":220,"y":260}},
    {"kind":"place-component","symbol":"port","id":"PIN_OUT","reference":"OUT","position":{"x":500,"y":260}}
  ]
}
```

**第 2 次批量连线、端口方向与 MOS 宽长**（内置 MOS 键为小写 `w`/`l`，写大写会重名回滚）：
```json
{
  "actions": [
    {"kind":"connect","from":{"kind":"pin","instance":{"kind":"instance","id":"VDD1"},"pin":"P"},"to":{"kind":"pin","instance":{"kind":"instance","id":"MP1"},"pin":"S"}},
    {"kind":"connect","from":{"kind":"pin","instance":{"kind":"instance","id":"MP1"},"pin":"B"},"to":{"kind":"pin","instance":{"kind":"instance","id":"MP1"},"pin":"S"}},
    {"kind":"connect","from":{"kind":"pin","instance":{"kind":"instance","id":"MP1"},"pin":"D"},"to":{"kind":"pin","instance":{"kind":"instance","id":"MN1"},"pin":"D"}},
    {"kind":"connect","from":{"kind":"pin","instance":{"kind":"instance","id":"MN1"},"pin":"S"},"to":{"kind":"pin","instance":{"kind":"instance","id":"GND1"},"pin":"0"}},
    {"kind":"connect","from":{"kind":"pin","instance":{"kind":"instance","id":"MN1"},"pin":"B"},"to":{"kind":"pin","instance":{"kind":"instance","id":"MN1"},"pin":"S"}},
    {"kind":"connect","from":{"kind":"pin","instance":{"kind":"instance","id":"PIN_IN"},"pin":"P"},"to":{"kind":"pin","instance":{"kind":"instance","id":"MP1"},"pin":"G"}},
    {"kind":"connect","from":{"kind":"pin","instance":{"kind":"instance","id":"MP1"},"pin":"G"},"to":{"kind":"pin","instance":{"kind":"instance","id":"MN1"},"pin":"G"}},
    {"kind":"connect","from":{"kind":"pin","instance":{"kind":"instance","id":"MP1"},"pin":"D"},"to":{"kind":"pin","instance":{"kind":"instance","id":"PIN_OUT"},"pin":"P"}},
    {"kind":"set-port-direction","target":{"kind":"port-name","name":"IN"},"direction":"input"},
    {"kind":"set-port-direction","target":{"kind":"port-name","name":"OUT"},"direction":"output"},
    {"kind":"set-property","target":{"kind":"instance","id":"MP1"},"set":{"w":"2u","l":"180n"}},
    {"kind":"set-property","target":{"kind":"instance","id":"MN1"},"set":{"w":"1u","l":"180n"}}
  ]
}
```

回读核对栅极接 `IN`、漏极接 `OUT`、MP1 源体接 `VDD`、MN1 源体接 `0`。未绑 MOS 模型会报 `MISSING_MODEL_TARGET`，导出网表前按工艺补齐模型再验。

## 4. 多画布与子助手协作

- **开图配对**：子助手禁调 `ask_user_question`/`canvas_open(createNew: true)`；调 `canvas_open(editorInstanceId)` 仅静默验就绪（未配对报 `PAIRING_REQUIRED`）。
- **并发基线**：多模块建议 1:1 独立画布并行；同画布 FIFO 排队，子助手须先 `canvas_read` 建基线再 `canvas_edit`，禁工程级 `undo`/`redo`，遇 `CANVAS_WRITE_CONFLICT` 须重读重算、禁盲目重放。
- **导出隔离**：子助手相对路径落自身工作目录（不越主工作区），并发同目标触发 `EXPORT_CONFLICT`。

## 5. 深入参考（按需读取）

| 遇到什么问题再读 | 文件 |
|---|---|
| 模拟电路排版美学（节距、留白、差分对/电流镜/折叠共源共栅布局、SVG 目视验收清单） | [references/circuit-style-knowledge.md](references/circuit-style-knowledge.md) |
| 旋转/镜像几何、MOS 衬底、总线/向量、开关/耦合电感、标签一键整理、层次化 Cell 与扩展符号 | [references/actions-and-symbols.md](references/actions-and-symbols.md) |
| 多画布并行、同画布乐观锁基线、冲突/不确定回执恢复与子助手导出隔离细则 | [references/multi-agent-collaboration.md](references/multi-agent-collaboration.md) |
