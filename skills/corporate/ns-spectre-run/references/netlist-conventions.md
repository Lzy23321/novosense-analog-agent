# 独立 Spectre 网表（.scs）写法与参数化规范

> 需要手写、修改或模板化独立 `.scs` 测试网表时读取本文件。

## 1. 最小可运行网表骨架

```spectre
simulator lang=spectre
global 0

// 1. 工艺模型（路径以当前项目 PDK 实际配置为准）
include "<pdk_model_toplevel.scs>" section=tt

// 2. 设计参数（集中在顶部，便于模板替换与复现）
parameters vdd=1.8 cload=1p

// 3. 电路与激励（建议 include 独立的 dut.scs / tb.scs）
// include "dut.scs"
Vdd (VDD 0) vsource dc=vdd
R0 (VDD OUT) resistor r=10k
C0 (OUT 0) capacitor c=cload

// 4. 仿真选项与分析语句
dcOp dc write="spectre.dc"
dcOpInfo info what=oppoint where=rawfile
ac ac start=1 stop=1G dec=20
tran tran stop=100n errpreset=moderate

// 5. 显式保存关键节点，控制 .raw 体积
save VDD OUT
saveOptions options save=selected
```

## 2. 常用分析语句与默认输出文件名

| 分析类型 | 常用语句示例 | 默认 PSF 文件名 | 主要键 |
|---|---|---|---|
| 直流工作点 | `dcOp dc` + `dcOpInfo info what=oppoint where=rawfile` | `dcOp.dc` / `dcOpInfo.info` | 节点电压、`"inst:gm"` 等 |
| 交流小信号 | `ac ac start=1 stop=10G dec=20` | `ac.ac` | `freq`、复数节点信号 |
| 瞬态分析 | `tran tran stop=1u errpreset=conservative` | `tran.tran` | `time`、节点电压/支路电流 |
| 周期稳态（PSS） | `pss pss fund=100M harms=10 errpreset=conservative autotstab=yes saveinit=yes` | `pss.td.pss` | `time`（单个稳态周期） |
| 周期噪声（Pnoise） | 紧跟 `pss` 后声明 `pnoise pnoise start=1k stop=50M ...` | `pnoise*.pnoise` | `freq`、`out`（噪声谱密度） |

## 3. 常用精度与收敛选项

- `errpreset=conservative`：高精度验证/签核优先；快速初步检查可用 `moderate`。
- `autotstab=yes`：PSS 分析自动判定稳态建立时间。
- `saveinit=yes`：保存初始瞬态波形，便于核查建立过程是否真正进入稳态。
- `maxiters=200`：直流或收敛困难时适度提高迭代上限。

## 4. 安全的 Python 参数化模板方式

由于部分 Spectre 版本不支持 CLI `-param`，扫参统一采用**占位符模板 → 生成带参数快照的新 `.scs`**，不原地覆盖模板：

```spectre
// experiments/<block>/netlist/runs/tb_template.scs
parameters vdd=@@VDD@@ w_in=@@W_IN@@
```

```python
from pathlib import Path

tpl = Path("ai_sim/experiments/my_block/netlist/runs/tb_template.scs").read_text(encoding="utf-8")
rendered = tpl.replace("@@VDD@@", "1.8").replace("@@W_IN@@", "4u")
run_netlist = Path("/simulation/<user>/ai_sim/<proj_key>/<run_id>/input.scs")
run_netlist.parent.mkdir(parents=True, exist_ok=True)
run_netlist.write_text(rendered, encoding="utf-8")
```

**相对引用**：使用相对路径引用子电路或 Verilog-A 时，优先用 `netlist_path` 提交主网表。插件会通过 `-I` 添加主网表的源目录。直接传 `netlist_content` 没有源目录，可用已核实的绝对路径。
- 若网表中使用了相对路径 `include`（如 `include "dut.scs"`）或 Verilog-A（`.va`），生成到热盘 `input.scs` 时应把 `include` 改为绝对路径，或通过 `params={"include_files": [...]}` 显式传入依赖文件。
- 含 MOS 晶体管的网表文件开头注明端子顺序注释：`// MOS terminal order: D G S B`。

## 5. 无原理图手写网表时的二阶参数与 PDK 尺寸边界

当处于前期架构探索阶段、尚无原理图可导网表时，按以下 4 步处理晶体管二阶参数，避免“带宽乐观失真”或“乱填假参数”：

1. **先确认 PDK 器件模型类型**：
   - **带 wrapper `.subckt` 的工艺模型**（如 `nch_mac` 等宏模型）：子电路内部通常会根据 `w/l/nf/m` 自动计算 `as/ad/ps/pd` 乃至部分版图应力参数，直接按模型端口传 `w/l/nf/m` 即可；
   - **裸 BSIM/PSP 模型**：查看模型卡是否定义了 `hdif`（若有，缺省 `as/ad/ps/pd` 时 Spectre 会按 `hdif` 估算；若无，缺省等于零源漏结电容，瞬态速度和相位裕度会偏乐观）。
2. **源漏扩散寄生（`as / ad / ps / pd`）处理**：
   - 若为裸模型且无 `hdif`，优先从同 PDK 任意一份已有网表反推单边扩散长度 $L_{\text{diff}} \approx as / w$，按单指 $as = ad = W \cdot L_{\text{diff}}$、$ps = pd = 2(W + L_{\text{diff}})$（多指共享源漏再按奇偶指折算）做合理估算；
   - 若无法获取工艺扩散尺寸且仅做 DC / $g_m$ / 架构趋势摸底，可暂不手填，但必须在汇报中显式声明**“未含源漏结电容近似，不作为速度/相位裕度定型依据”**。
3. **先进工艺版图效应（LOD `sa/sb/sd`、WPE `sca/scb/scc` 等）**：
   - **严禁凭感觉编造数值**，统一留空交由 Foundry 模型卡的默认典型值处理。
4. **PDK 尺寸边界守卫与定型闭环**：
   - 每次仿真后检查 `spectre.out` 是否出现 binning / 越界 / 几何非法警告，命中即判定尺寸越界并修正；
   - 方案定型与正式验收前，必须回到 Virtuoso 原理图放置真实 PDK 器件并触发 CDF 回调（或通过 `si -batch` / Maestro 导出正式网表）复核一次。
