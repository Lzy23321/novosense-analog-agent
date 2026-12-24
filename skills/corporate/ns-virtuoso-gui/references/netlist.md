# 网表与批量出网表（Netlist & `si -batch`）

> **入口分工（先选对工具）**：
> - **从零搭电路、获取单管或若干器件的真实 PDK 寄生网表行**（如自动计算 `as`/`ad`/`ps`/`pd` 等）：优先使用 **`pdk_netlist_gen`**；
> - **对工程库中已画好的完整原理图导出整图网表**（或将 CDL/Spectre 反向导回 Virtuoso 原理图）：按本册使用 Virtuoso `client.schematic.export_netlist()`、`si -batch` 或 Maestro `maeCreateNetlistForCorner`。

## 常见网表格式

### CDL（Circuit Description Language）

SPICE 兼容格式，常用于 LVS 验证和原理图导入。

```spice
.SUBCKT cap_unit TOP BOT
C0 TOP BOT cap C=1e-14
.ENDS

.SUBCKT cap_array_4b TOP BOT<3:0>
XC_b0_0 TOP BOT<0> cap_unit
XC_b1_0 TOP BOT<1> cap_unit
.ENDS
```

语法要点：
- `.SUBCKT name pin1 pin2 ...` / `.ENDS`
- 基本器件实例：`name node1 node2 model [params]`
- 子电路实例：`Xname node1 node2 subcktName [params]`
- 总线表示法：`BOT<3:0>`、`BOT<0>`

### Spectre

Cadence Spectre 仿真器专用格式，用于电路仿真。

```spectre
subckt cap_unit (TOP BOT)
    C0 (TOP BOT) capacitor c=1e-14
ends cap_unit

XC_b0_0 (TOP BOT\<0\>) cap_unit
```

语法要点：
- `subckt name (pin1 pin2)` / `ends name`
- 实例：`name (node1 node2) model param=value`
- 总线表示法：`BOT\<0\>`（尖括号需要反斜杠转义）
- 器件名使用全称：`capacitor`、`resistor`、`inductor`（而非 `cap`、`res`、`ind`）

### 核心差异对比

| | CDL | Spectre |
|--|-----|---------|
| 用途 | LVS、原理图导入 | 电路仿真 |
| 引脚语法 | `TOP BOT` | `(TOP BOT)` |
| 器件名称 | 简称：`cap`、`res`、`ind` | 全称：`capacitor`、`resistor`、`inductor` |
| 总线转义 | `BOT<0>` | `BOT\<0\>` |
| 子电路结束 | `.ENDS` | `ends name` |
| 参数写法 | `C=1e-14` | `c=1e-14` |
| 大小写习惯 | 关键字多为大写 | 小写 |

## 参数名映射

部分参数在原理图 CDF 与网表中的名称不同：

| 原理图 CDF | Spectre/CDL 网表 | 说明 |
|------------|------------------|------|
| `acm` | `mag` | AC 幅度 |
| `vdc` | `dc` | DC 电压 |
| `r` | `r` | 电阻值（相同） |
| `c` | `c` | 电容值（相同） |

## 激励源器件映射

原理图中的 `analogLib/vsin` 在 Spectre 网表中会变成 `vsource type=sine`。Spectre 中并没有独立的 `vsin` 器件——它只是 `vsource` 的一种工作模式。

用 `spiceIn` 导入包含 `vsin` 的 CDL 时，会生成 `analogLib/vsource`（而非 `analogLib/vsin`）。如果希望原理图中是 `vsin`，可以采用以下任一方式：
- 导入后手动更换该实例的 master
- 使用 `client.schematic.modify()` 用正确的 master 添加激励源
- 通过 SKILL 添加激励源：`dbCreateInst(cv dbOpenCellView("analogLib" "vsin" "symbol") ...)`

## 导入：CDL → Virtuoso 原理图

使用 `spiceIn`（Cadence 命令行工具）。必须在本机独立 shell 中运行（或通过高层 `client.schematic.import_netlist()`），**切勿在 SKILL 里通过 `system()` 调用**。

```bash
spiceIn -language SPICE \
  -netlistFile input.cdl \
  -outputLib PLAYGROUND_LLM \
  -reflibList "analogLib basic" \
  -devmapFile devmap.txt
```

器件映射文件（`devmap.txt`）：
```text
devselect := resistor res
devselect := capacitor cap
devselect := inductor ind
```

`spiceIn` 导入后**生成符号（Symbol）**：
```python
result = client.symbol.generate_from_schematic(
    lib,
    cell,
    sort_pins="alphanumeric",
    overwrite=False,
)
print(result.terminal_names, result.pin_order)
```
该辅助方法封装了 `schSchemToPinList` + `schPinListToSymbol`，会自动恢复会话原有的引脚排序设置，并在返回前校验生成的端口及有效引脚顺序。设置 `overwrite=True` 可通过带备份和回滚能力的事务替换已关闭的现有符号，而不会触发 GUI 替换弹窗。

关键要点：
- **自动连线** —— 器件实例、网络、引脚全部自动连通
- **自动为子电路生成符号**（前提是参考库中有对应基础符号）
- **必须在独立 shell 中运行** —— `spiceIn` 内部会拉起一个 Virtuoso 进程，若从 SKILL `system()` 调用会导致 CIW 死锁
- 单元名直接取自 CDL 中的 `.SUBCKT` 名称
- `spiceIn` 路径：`{cdsGetInstPath()}/bin/spiceIn`
- 需要配置 Cadence 环境变量：`LM_LICENSE_FILE`、`IC_HOME`、`LD_LIBRARY_PATH`

## 导出：Virtuoso 原理图 → Spectre 网表

### 方式一：高层 Python API（推荐）

直接调用 `client.schematic.export_netlist()`（详见 [schematic-python-api.md](schematic-python-api.md)）：

```python
exported = client.schematic.export_netlist(
    "demoLib", "tb_amp", "artifacts/tb_amp_netlist", simulator="spectre"
)
```

### 方式二：通过 Maestro（`maeCreateNetlistForCorner`）

如果已有打开的 Maestro 会话，或需要带仿真分析、变量解析与模型 include 的完整网表，使用 `maeCreateNetlistForCorner`：

```python
# 创建临时 maestro（若尚未创建）
ses = client.execute_skill(f'maeOpenSetup("{lib}" "{cell}" "maestro")').output.strip('"')
client.execute_skill(
    f'maeCreateTest("T1" ?lib "{lib}" ?cell "{cell}" ?view "schematic" ?simulator "spectre" ?session "{ses}")'
)
client.execute_skill(f'maeSaveSetup(?lib "{lib}" ?cell "{cell}" ?view "maestro" ?session "{ses}")')

# 导出网表到共享目录（当前工作区或 $VB_REMOTE_SCRATCH_ROOT，勿用 /tmp）
import os
out_dir = os.path.join(os.environ["VB_REMOTE_SCRATCH_ROOT"], "netlist_dir")
os.makedirs(out_dir, exist_ok=True)
client.execute_skill(f'maeCreateNetlistForCorner("T1" "Nominal" "{out_dir}")')
# 输出文件直接读取：f"{out_dir}/netlist/input.scs"
```

也可以在已有 Maestro 会话的 CIW 中直接执行（`<out_dir>` 同样取当前工作区或 `$VB_REMOTE_SCRATCH_ROOT` 子目录）：

```scheme
maeCreateNetlistForCorner("IB_PSS" "Nominal" "<out_dir>")
; Output: <out_dir>/netlist/input.scs

; 在 Virtuoso GUI 中查看
view("<out_dir>/netlist/input.scs")
```

关键要点：
- 输出为 Spectre 格式（非 CDL）
- 完整且准确 —— 包含子电路层次、模型 include、已解析的 `parameters` 以及仿真器选项
- 在 Virtuoso 外部通过 `si -batch` 导出 `auCdl` 并**不可靠**（缺少 SKILL 回调环境）

## 直接读取原理图数据库 → 组装网表

可以直接通过 SKILL 读取原理图数据库（实例、网络、端口），然后拼装成任意目标网表格式，无需依赖外部 netlister。

常用 SKILL 访问器：
- `cv~>instances` → 所有器件实例
- `inst~>instTerms` → 实例端口
- `instTerm~>net~>name` → 所连接的网络名
- `cv~>nets` → 所有网络
- `net~>instTerms` → 挂在该网络上的所有 `inst.term` 对
- `cv~>terminals` → 顶层引脚及其方向

由此拿到的连通性信息与 CDL 或 Spectre netlister 一致——只需按目标格式进行排版即可。需要留意以下细节：
- 总线表示法：原理图中是 `BOT<0>`，Spectre 中是 `BOT\<0\>`
- 器件名称：CDL 用 `cap`，Spectre 用 `capacitor`
- 引脚顺序：CDL 按位置顺序排布，Spectre 使用 `(node1 node2)`
- 参数格式：CDL 为 `C=1e-14`，Spectre 为 `c=1e-14`

## 往返闭环：创建 → 导出 → 导入

```text
Python API → Virtuoso 原理图
                ↓ maeCreateNetlistForCorner / export_netlist
           Spectre 网表
                ↓ 文本转换（Spectre → CDL）
              CDL 文件
                ↓ spiceIn（本机独立 shell）
           Virtuoso 原理图（新单元名）
```

Spectre → CDL 转换只需简单的文本处理：
- `subckt name (pins)` → `.SUBCKT name pins`
- `ends name` → `.ENDS`
- `(node1 node2) capacitor c=` → `node1 node2 cap C=`
- 去掉总线尖括号前的反斜杠转义

## 示例网表

下面展示一个 2-bit CDAC（`cap_unit` × [1,2]）的结构示意，电容顶板通过一个 1Ω 电阻连到 `VOUT`：

```text
        VOUT ──[R0 1Ω]── TOP ──┬── cap_unit (BOT<0>)  ← bit0, ×1
                                ├── cap_unit (BOT<1>)  ← bit1, ×2
                                └── cap_unit (BOT<1>)
```

随本册附带的 3 份实测示例文件位于 `netlist_samples/` —— 一个两级 RC 低通级联电路（`rc_unit` → `rc_cascade_2` → 带 `vsin` 源的 `tb_rc_cascade`），来自真实的 CDL → `spiceIn` → Virtuoso → 导出流程，且经过 AC 仿真验证（159 MHz 处呈二阶滚降）：

- [netlist_samples/rc_cascade.cdl](netlist_samples/rc_cascade.cdl) —— CDL 输入（单一事实来源，喂给 `spiceIn`）
- [netlist_samples/rc_cascade.scs](netlist_samples/rc_cascade.scs) —— Spectre 输出（通过 `maeCreateNetlistForCorner` 导出）
- [netlist_samples/rc_cascade.connectivity.txt](netlist_samples/rc_cascade.connectivity.txt) —— 原理图读取结果（包含全部 3 层结构）

如需不开 Maestro 批量通过 `si -batch` 导出整图网表，请读 [batch-netlist-si.md](batch-netlist-si.md)。
