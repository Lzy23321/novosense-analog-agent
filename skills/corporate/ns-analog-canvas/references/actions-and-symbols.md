# Analog Canvas 常用动作字段与扩展符号速查

> 仅在画布需要用到基础 MOS/无源/端口之外的符号、电源轨、标签排版、旋转镜像或网表导出参数时读取本文件。

## 1. 常用扩展动作格式（`canvas_edit` · `operation: "apply_actions"`）

- **电源轨（`add-power-rail`）**：
  ```json
  { "kind": "add-power-rail", "name": "VDD", "scope": "global", "start": { "x": 200, "y": 120 }, "end": { "x": 520, "y": 120 }, "joinPins": true }
  ```
- **移动器件（`move`）**：
  ```json
  { "kind": "move", "target": { "kind": "instance", "id": "MN1" }, "position": { "x": 360, "y": 340 } }
  ```
- **旋转 / 镜像（`rotate` / `mirror`）**：
  先用 `canvas_describe(tool="apply_actions", action="rotate")` 或 `action="mirror"` 确认精确枚举值后再批量调用。
- **修改属性（`set-property`）**：
  ```json
  { "kind": "set-property", "target": { "kind": "instance", "id": "R1" }, "set": { "value": "10k" } }
  ```
- **端口方向（`set-port-direction`）**：
  `target` 支持 `{ "kind": "port-name", "name": "IN" }`、`{ "kind": "port", "id": "..." }` 或 `{ "kind": "terminal", "id": "..." }`；`direction` 为 `"input"` / `"output"` / `"inout"`。
- **删除器件或连线**：使用 `delete` 或 `delete-wires`，动作名不确定时仅针对该动作调一次 `canvas_describe(tool="apply_actions", action="...")`。

## 2. 常用 `canvas_read` 查询类型

- `operation: "get_context"`：读取当前项目概览、文档列表和修订号。
- `operation: "inspect"`：
  - `input: { "target": { "kind": "document" }, "detail": "parts" }`（或 `"full"`）
  - `input: { "target": { "kind": "pins", "instanceIds": ["MP1", "MN1"] } }`
  - `input: { "target": { "kind": "connectivity" } }`（核对各网络连接的引脚清单）
  - `input: { "target": { "kind": "diagnostics" } }`（ERC 警告/错误）
- `operation: "verify"`：执行结构与连通性核验（无需额外必填参数）。
- `operation: "netlist_code"`：`input: { "action": "read", "format": "spectre" }`（或 `"spice"`）。只读，不可写回。

## 3. 扩展内置符号速查（共 166 种，摘录模拟/混模高频项）

- **运放与比较器**：
  - `opamp` `[IN+,IN-,OUT,VDD,VSS]`、`opamp-inputs-swapped`、`opamp-wide`
  - `opamp-differential` `[IN+,IN-,OUT+,OUT-,VDD,VSS,VOCM]`
  - `comparator` `[IN+,IN-,OUT,VDD,VSS]`、`comparator-differential`
  - `transconductance` `[A,Y,VDD,VSS]`、`differential-transconductance`、`fully-differential-transconductance`
- **特种晶体管与二极管**：
  - `depletion-nmos` / `depletion-pmos` / `ndmos` / `pdmos` `[D,G,S,B]`
  - `njfet` / `pjfet` / `mesfet` `[D,G,S]`、`igbt` `[C,G,E]`
  - `schottky-diode` / `zener-diode` / `varactor-diode` / `led` / `photodiode` `[A,K]`
- **无源与磁性元件**：
  - `polarized-capacitor` `[1,2]`、`variable-resistor` / `variable-capacitor` / `variable-inductor` `[P1,P2]`、`potentiometer` `[1,W,2]`
  - `tcoil` `[1,2,3]`、`xfmr` `[P-,P+,S-,S+]`、`center-tap-xfmr`、`transmission-line` `[P1,N1,P2,N2]`
- **开关与数字门**：
  - `ideal-switch` `[1,2]`、`voltage-controlled-switch` `[P,N,CP,CN]`、`spdt-switch` `[COM,A,B]`、`chopper` `[INP,INN,OUTP,OUTN]`
  - `inverter` `[A,Y,VDD,VSS]`、`buffer`、`and-gate`、`nand-gate`、`or-gate`、`nor-gate`、`d-flip-flop` `[D,CK,Q,QBAR,VDD,VSS]`
- **电源与信号源**：
  - `sine-voltage-source` `[+,-]`、`noise-voltage-source` `[+,-]`、`controlled-current-source` `[+,-,CTRL]`、`vccs` / `cccs` `[+,-]`
  - `voltage-reference` `[IN,GND,OUT]`、`voltage-regulator` `[IN,GND,OUT]`
