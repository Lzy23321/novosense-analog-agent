# 网表清洗示例、验证步骤与交付核对清单

> 在整理完成后自查质量、参考标准输出风格或编写验证步骤时读取本文件。

## 1. 网表内部语义分组建议

对于扁平的晶体管级 DUT，按信号流与功能分段排列，并加简短分区注释：
1. 端口与端子顺序说明（`// MOS terminal order: D G S B`）
2. 偏置产生与电流镜支路
3. 输入级 / 采样开关 / 比较器主级
4. 增益级 / 锁存级 / 输出驱动级
5. 补偿网络、共模反馈（CMFB）与辅助开关
6. 尚待确认的评审备注（列出未完全确认的节点或参数差异）

这样既方便工程师按电路原理图顺序审读，也方便后续针对关键支路定位器件参数。

## 2. 清洗前后对照示例（精简参考版示意）

### 清洗前（ADE 原始输出片段）
```spectre
M0 (net12 VINP net7 VSS) nch_18 l=500n w=2u nf=4 m=1 ad=1.2p as=1.2p pd=5u ps=5u sa=200n sb=200n sca=10
M1 (net14 VINN net7 VSS) nch_18 l=500n w=2u nf=4 m=1 ad=1.2p as=1.2p pd=5u ps=5u sa=200n sb=200n sca=10
M2 (net7 net3 VSS VSS) nch_18 l=1u w=4u nf=4 m=1 ad=2.4p as=2.4p pd=9u ps=9u sa=200n sb=200n sca=10
```

### 清洗后（`netlist/dut/ota_core.scs`）
```spectre
// MOS terminal order: D G S B (drain gate source bulk/body)
// Note: stripped reference deck (layout tail params removed; validate against raw deck)

subckt ota_core (VINP VINN VOUTP VOUTN VBIAS VDD VSS)
  // Tail current source
  mn_tail (tail_src VBIAS VSS VSS) nch_18 l=1u w=4u nf=4 m=1

  // Differential input pair
  mn_in_p (VOUTN VINP tail_src VSS) nch_18 l=500n w=2u nf=4 m=1
  mn_in_n (VOUTP VINN tail_src VSS) nch_18 l=500n w=2u nf=4 m=1
ends ota_core
```

## 3. 验证步骤

1. **运行内置只读质检脚本**：
   ```bash
   python3 scripts/check_spectre_netlist.py netlist/dut/ota_core.scs --mode dut
   python3 scripts/check_spectre_netlist.py netlist/tb/tb_ota.scs --mode tb
   python3 scripts/check_spectre_netlist.py netlist/runs/run_ac.scs --mode run
   ```
   - 关注 `error`（如 `subckt`/`ends` 不匹配）和 `warn`（如 DUT 内混入分析/顶层激励，或精简版仍有残留尾参数）；
   - `info` 级提示（随机节点名/泛化器件名）逐条确认：已知含义就改名，确实未知就留注释。
   - 如需机器解析结果，加 `--format json`；需在门禁下遇告警即失败，加 `--fail-on-issues`。
2. **Spectre 等效烟测（环境可用时）**：
   - 先拿**仿真等效版**跑一次 DC 工作点 + 主分析，与 `raw/` 原始网表核对关键节点电压、电流和核心指标，确认拆分和重命名零偏差；
   - 如同时输出了**精简参考版**，单独对比其与完整版的误差并写入开头注释。

## 4. 交付前核对清单

- [ ] 原始 ADE / PEX 网表保存在 `raw/` 中且未被修改；
- [ ] DUT 文件内无电源、时钟、激励、扫描、save、探针或分析语句；
- [ ] 所有含 MOS 的网表文件开头均已注明 `// MOS terminal order: D G S B`；
- [ ] 仿真等效版保留全部 MOS 参数；精简参考版已显式声明去除项与误差对比；
- [ ] 随机节点名与器件名已按电路含义重命名，未确认项已写评审备注而非猜测；
- [ ] 已跑过 `scripts/check_spectre_netlist.py` 并消除所有结构性报错与边界混杂警告。
