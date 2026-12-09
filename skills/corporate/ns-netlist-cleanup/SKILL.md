---
name: ns-netlist-cleanup
description: 当需要将 ADE 或 PEX 导出的杂乱 Spectre/SPICE 晶体管网表按电路语义整理成可读、可评审、可复用的参考网表（拆分 DUT/测试平台/运行网表、重命名随机节点与器件、按需精简版图尾参数并校验边界）时使用本技能。零 Virtuoso 依赖；配套脚本仅做只读检查，核心清理靠模型理解电路完成。
metadata:
  title: Spectre 网表语义清洗与规范化
  category: sim-verify
  tier: catalog
---
# Spectre 网表语义清洗与规范化

本技能用于把工具生成的杂乱 Spectre/SPICE 网表整理成**人看得懂、AI 读得省上下文、且便于评审与复用的分层参考网表**。**不依赖 Virtuoso 或 Bridge，可完全离线独立使用。**

## 1. 核心原则

- **语义理解为主，脚本质检为辅**：绝对不要做盲目的正则批量替换。电路边界、节点功能含义、实例语义命名必须由模型结合连接拓扑判断；配套脚本 `scripts/check_spectre_netlist.py` **纯只读、零外部依赖**，仅在整理完成后报告残留脏点。
- **永不原地修改原始网表**：原始 ADE / PEX 导出文件完整保留在 `raw/` 中只读备查。
- **区分两类产物**：
  - **仿真等效版（默认）**：保留所有影响数值行为的 MOS 参数、器件与仿真选项，确保与原网表仿真结果一致；
  - **精简参考版（按需显式选择）**：可去除版图附带尾参数以压缩篇幅、方便架构评审或原理图级推理，但必须明确标注并与完整版对照验证误差。

## 2. 标准整理流程（5 步）

1. **保护原件并通读上下文**：确认原始网表不动；通读端口、层次、偏置、时钟、激励、探针与测量语句，理清 DUT 边界。
2. **按需查阅规则**：清洗真实工程网表前，先读 `references/rules-and-naming.md` 对齐拆分与命名规范。
3. **拟定语义清洗方案**：先列出 4 项清单再动笔写文件：
   - **DUT（`netlist/dut/`）**：纯电路子电路与必要封装，**不得包含**电源、时钟、扫描、保存、探针或分析语句；
   - **测试平台（`netlist/tb/`）**：电源、时钟、激励、负载、探针与辅助模块；
   - **运行网表（`netlist/runs/`）**：参数定义、模型 `include`、Corner、保存列表与分析语句；
   - **重命名映射表 + 待确认备注**：已知功能的随机名（`net1`、`_net23`、`I42`、`M0`）映射为语义名；含义不明确的保留备注、**严禁瞎猜**。
4. **落盘分层网表**：输出到当前实验目录（如 `<workspace>/ai_sim/experiments/<模块>/netlist/`），并在每个含 MOS 器件的文件或段落开头写明端子顺序注释：
   ```spectre
   // MOS terminal order: D G S B (drain gate source bulk/body)
   ```
5. **运行只读质检脚本并按需烟测**：整理完成后执行本技能自带的纯只读检查器（只读不改文件）：
   ```bash
   python3 scripts/check_spectre_netlist.py <dut_file.scs> --mode dut
   python3 scripts/check_spectre_netlist.py <tb_file.scs> --mode tb
   ```
   若本机 Spectre 可用，建议用 `ns-spectre` 跑一次短仿真对比，确认清洗后电路行为未偏离原网表。

## 3. 必守红线

- **默认保留 MOS 全部实例参数**；仅当工程师明确要求“精简参考版”时，才去除 `ad/as`、`pd/ps`、`nrd/nrs`、`sa/sb/sca/scb`、`sp*`、DFM/应力/邻近效应尾参数，且须注明性能预期差异。
- **不为了好看强行增造虚假子电路层次**：扁平晶体管模块靠分区注释、合理顺序与语义命名提升可读性即可。
- **严禁靠删减 PEX 寄生网格冒充版图后降阶**：后仿等效验证必须保留原提取网表或使用专门的降阶流程。

## 4. 按需参考资料与工具

| 场景 | 路径 |
|---|---|
| 拆分边界、MOS 参数保留清单、拓扑推断方法、语义命名与无源器件合并规则 | [references/rules-and-naming.md](references/rules-and-naming.md) |
| 语义分组建议、仿真验证步骤、交付核对清单与清洗前后完整对照示例 | [references/examples-and-checklist.md](references/examples-and-checklist.md) |
| 纯只读网表质检脚本（Python 3 标准库、零写入、支持 text/json 输出） | [scripts/check_spectre_netlist.py](scripts/check_spectre_netlist.py) |
