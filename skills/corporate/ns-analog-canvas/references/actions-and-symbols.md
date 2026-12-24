# Analog Canvas 常用动作字段、布局编辑与扩展符号速查

> 仅在画布需要用到旋转/镜像几何、MOS 衬底接法、总线/向量、标签排版、层次化 Cell、受控源/开关/耦合电感或扩展内置符号时读取本文件。排版美学与经典拓扑布局见 [circuit-style-knowledge.md](circuit-style-knowledge.md)。

## 1. 常用动作格式（`canvas_edit` · `operation: "apply_actions"`）

- **电源轨（`add-power-rail` / `extend-power-rail`）**：
  ```json
  { "kind": "add-power-rail", "name": "VDD", "scope": "global", "start": { "x": 200, "y": 120 }, "end": { "x": 520, "y": 120 }, "joinPins": true }
  ```
  注：电源轨只用于供电网名（地请用 `ground` / `named-ground`，勿用 `0`/`GND` 建轨）；`joinPins: true` 才会把落在轨上的引脚连入该网。
- **移动与成块平移（`move` / `transform`）**：
  - 单个器件：`{ "kind": "move", "target": { "kind": "instance", "id": "MN1" }, "position": { "x": 360, "y": 340 } }`
  - 整体紧凑化：选中一片区域后用 `transform` 整体平移，区域内连线会随之移动，只需重连块间少量连线（具体字段用 `canvas_describe(tool="apply_actions", action="transform")` 查一次）。
- **旋转 / 镜像几何规则（`rotate` / `mirror`）**：
  - 坐标系原点 `y` 轴向下；编辑器先顺时针旋转偏移，再按原点做镜像：
    - `rotation: 90`：`(x, y) → (-y, x)`；`180`：`(-x, -y)`；`270`：`(y, -x)`
    - 常用朝向：电阻水平且 `1` 脚在左用 `rotation: 270`；二极管朝下用 `rotation: 90`。
    - `mirror: "horizontal"` 对 `x` 取反，`"vertical"` 对 `y` 取反，`"both"` 同时取反。
  - 具体枚举先用 `canvas_describe(tool="apply_actions", action="rotate")` 或 `action="mirror"` 核对后再批量调用。
- **修改属性与显示别名（`set-property` / `set-display-alias`）**：
  - `{ "kind": "set-property", "target": { "kind": "instance", "id": "R1" }, "set": { "value": "10k" } }`
  - 需把运放 `X1` 显示为 `A1` 或自定义下标外观时用 `set-display-alias`（不改底层网表 `reference`）；注意网表 `reference` 只允许字母、数字与下划线 `_`。
- **一键整理标签（`arrange-labels` / `apply-label-preset`）**：
  - `arrange-labels` 可按 `side: "left"|"right"|"top"|"bottom"|"outside"` 避障整理标注（差分对推荐 `"outside"`），`referenceStyle: "first-letter-subscript"` 可将 `RBIAS` 排版为 R_BIAS，`includeManual: true` 修复重叠标注。
  - `{ "kind": "apply-label-preset", "preset": "textbook" }` 可一键切换教科书风格（隐藏 MOS 宽长、保留 `×m`、统一首字母下标并自动避障）。
- **端口方向与供电渲染（`set-port-direction` / `render-net-as`）**：
  - `set-port-direction`：`target` 支持 `{ "kind": "port-name", "name": "IN" }`、`{ "kind": "port", "id": "..." }` 或 `{ "kind": "terminal", "id": "..." }`；`direction` 为 `"input"` / `"output"` / `"inout"`。
  - `render-net-as`（`as: "ground"|"supply"`）可将某网络转为教科书式每引脚局部电源/地符号并清理冗余长线，自动保持原网络作用域与网表等价。
- **删除器件或连线**：使用 `delete` 或 `delete-wires`，动作名不确定时用 `canvas_describe(tool="apply_actions", action="...")` 精准查询。

## 2. MOS 衬底、总线/向量、开关/电感与层次化 Cell

- **MOS 衬底（B 脚）三种接法**：
  1. **画虚线连线**：将 `B` 脚显式拉虚线接到外部偏置网或需要避障绕行时，建议提供 `via` 路径点（如从沟道引出短桩 `X+20`）；简单同管 `B`–`S` 直连可省略 `via` 直接 `connect`；
  2. **不画线只绑定网络**：3 端 MOS 可用 `{ "kind": "set-terminal-net", "target": ..., "pin": "B", "net": { "kind": "net", "name": "TAIL" } }` 直接在网表中绑网；
  3. **整图默认衬底**：`{ "kind": "set-mos-bulk-default", "mos": "pmos"|"nmos", "net": "VB" }`。
- **总线与向量信号（Bus / Ordered Members）**：
  - 端口和网络标签支持 `DATA<7:0>`、`DATA<7,3,0>` 及混合束 `CLK,RESET,DATA<3:0>`（最多 256 成员）。
  - 连线前先调 `canvas_read(operation="inspect", input={"target":{"kind":"pins",...}})` 读取 `members: [{id, name, netId}]`，目标引脚按需指定 `memberId`、`memberIds` 或 `selectionExpression`。
  - **含总线/向量的原理图导出结构化文件时，必须使用 `canvas_export(format="eda-source-v3", ...)`**（默认的 `eda-source` v2 仅支持标量单线）。
- **开关时钟相与耦合电感**：
  - 理想开关（`ideal-switch` / `closed-switch` / `spdt-switch`）用 `set-switch-control` 指定共享时钟相（如 `"Φ_1"`），由同名网络或端口驱动；自由文本不产生电气时钟连接。
  - 耦合电感用 `couple-inductors` 指定两个电感与耦合系数 `k`（`-1` 到 `1`），导出 SPICE `K` 卡 / Spectre `mutual_inductor`。
- **层次化子电路（Cell）**：
  - 建子模块：`create-cell` → 在子 `documentId` 中放 `port` → 父图用 `place-cell`（或放 `opamp`/`comparator` 等库符号后用 `set-model` 绑定同名 `Cell`）。
  - 多个父图复用同一子 `Cell` 时，单独改一处应先 `make-unique-cell`。

## 3. 常用 `canvas_read` 查询类型

- `operation: "get_context"`：读取当前项目概览、文档列表和修订号。
- `operation: "inspect"`：
  - `input: { "target": { "kind": "document" }, "detail": "parts" }`（或 `"full"`）
  - `input: { "target": { "kind": "pins", "instanceIds": ["MP1", "MN1"] } }`（查具体对象标注坐标请改用 `target: {"kind":"object",...}` 或先调 `canvas_describe(tool="inspect")` 核对字段）
  - `input: { "target": { "kind": "connectivity" } }`（核对各网络连接的引脚清单）
  - `input: { "target": { "kind": "diagnostics" } }`（ERC 警告/错误）
- `operation: "verify"`：执行结构与连通性核验（可传 `expectedNetlist` 做拓扑等价比对）。
- `operation: "netlist_code"`：`input: { "action": "read", "format": "spectre" }`（或 `"spice"`）。只读，不可写回。

## 4. 扩展内置符号速查（共 166 种，摘录模拟/混模高频项）

- **运放与比较器**：
  - `opamp` `[IN+,IN-,OUT,VDD,VSS]`、`opamp-inputs-swapped`、`opamp-wide`
  - `opamp-differential` `[IN+,IN-,OUT+,OUT-,VDD,VSS,VOCM]`
  - `comparator` `[IN+,IN-,OUT,VDD,VSS]`、`comparator-differential`
  - `transconductance` `[A,Y,VDD,VSS]`、`differential-transconductance`、`fully-differential-transconductance`
- **特种晶体管与二极管**：
  - `depletion-nmos` / `depletion-pmos` / `ndmos` / `pdmos` `[D,G,S,B]`
  - `njfet` / `pjfet` / `mesfet` `[D,G,S]`、`igbt` `[C,G,E]`
  - `schottky-diode` / `zener-diode` / `varactor-diode` / `led` / `photodiode` `[A,K]`
- **无源、占位块与磁性元件**：
  - `polarized-capacitor` `[1,2]`、`variable-resistor` / `variable-capacitor` / `variable-inductor` `[P1,P2]`、`potentiometer` `[1,W,2]`
  - `impedance` `[1,2]`、`two-port` `[P1,N1,P2,N2]`（通用功能块，可配 `set-model` 与 `set-display-alias`）
  - `tcoil` `[1,2,3]`、`xfmr` `[P-,P+,S-,S+]`、`center-tap-xfmr`、`transmission-line` `[P1,N1,P2,N2]`
- **开关与数字门**：
  - `ideal-switch` `[1,2]`、`closed-switch` `[1,2]`、`voltage-controlled-switch` `[P,N,CP,CN]`、`spdt-switch` `[COM,A,B]`、`chopper` `[INP,INN,OUTP,OUTN]`
  - `inverter` `[A,Y,VDD,VSS]`、`buffer`、`and-gate`、`nand-gate`、`or-gate`、`nor-gate`、`d-flip-flop` `[D,CK,Q,QBAR,VDD,VSS]`
- **电源与信号源**：
  - `sine-voltage-source` `[+,-]`、`noise-voltage-source` `[+,-]`、`controlled-current-source` `[+,-,CTRL]`、`vccs` / `cccs` `[+,-]`
  - `voltage-reference` `[IN,GND,OUT]`、`voltage-regulator` `[IN,GND,OUT]`
