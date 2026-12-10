---
name: ns-netlist-cleanup
description: 当需要把 ADE 或 PEX 导出的杂乱 Spectre/SPICE 网表按电路功能整理成可读、可评审、可复用的分层参考网表（拆分 DUT/测试平台/运行文件、把随机节点和器件改成有意义的名字、按需精简版图尾参数）时使用本技能。零 Virtuoso 依赖，可离线独立使用。
metadata:
  title: Spectre 网表语义清洗与整理
  category: sim-verify
  tier: catalog
---
# Spectre 网表语义清洗与整理

把工具自动生成的杂乱 Spectre/SPICE 网表整理成**工程师看得懂、AI 读得省上下文、方便评审和复用**的分层参考网表。整个过程离线完成，不依赖 Virtuoso 或 Bridge。

## 1. 先定清三件事

- **靠理解电路做整理，脚本只做最后质检**：别用粗暴的正则全局替换。哪些管子属于核心电路、每个节点叫什么名字（如 `vbg`、`vctrl`、`clk_n`），必须结合拓扑连接来判断；自带脚本 `scripts/check_spectre_netlist.py` 只读不改文件，专门在整理完帮你查漏网脏点。
- **原文件一律不动**：原始 ADE / PEX 导出文件留在 `raw/` 里只读备查，整理结果写到新目录，随时可对照回溯。
- **分清要哪一版产物**：
  - **仿真等效版（默认）**：保留所有影响电学结果的 MOS 参数、器件和仿真选项，保证整理后跑出来的波形和原网表一致；
  - **精简参考版（按需显式选择）**：只为看懂架构或做评审时，才去掉版图尾参数压缩篇幅，并写明“仅作结构参考，与完整版存在寄生误差”。

## 2. 整理 5 步走

1. **通读原网表理清边界**：确认原始文件只读；先理出端口、层次、偏置、时钟、激励、探针和分析语句，划清哪些属于 DUT、哪些属于测试平台。
2. **需要查细则时先翻参考**：遇到复杂参数保留或命名边界，先读 [references/rules-and-naming.md](references/rules-and-naming.md)。
3. **先列整理方案再写文件**：
   - **DUT（`netlist/dut/`）**：纯核心电路和必要子电路，不混入电源、激励、扫描、保存或分析语句；
   - **测试平台（`netlist/tb/`）**：电源、时钟、激励、负载和探针；
   - **运行入口（`netlist/runs/`）**：参数定义、模型 `include`、Corner、`save` 列表与分析语句；
   - **重命名对照表**：把 `net1`、`_net23`、`I42` 这类工具随机名映射成有意义的名字；拿不准功能的节点先留备注，不要瞎猜。
4. **写入分层网表并标明端子顺序**：输出到实验目录（如 `<workspace>/ai_sim/experiments/<模块>/netlist/`），在含 MOS 器件的文件开头写一句端子顺序注释，避免后续误读：
   ```spectre
   // MOS terminal order: D G S B (drain gate source bulk/body)
   ```
5. **跑只读质检脚本，有条件顺手烟测对比**：
   ```bash
   python3 scripts/check_spectre_netlist.py <dut_file.scs> --mode dut
   python3 scripts/check_spectre_netlist.py <tb_file.scs> --mode tb
   ```
   本机能跑 Spectre 时，顺手用 `ns-spectre-run` 跑一次短仿真对比原网表，确认功能没改偏。

## 3. 清洗时要注意的边界

- **默认保留全部 MOS 实例参数**：只有在工程师明确说要“精简参考版”时，才删 `ad/as`、`pd/ps`、`nrd/nrs`、`sa/sb/sca/scb`、`sp*` 等版图邻近/应力尾参数，并在文件头注明预期差异。
- **别为了好看硬造假子电路层次**：本来就是扁平的晶体管级模块，用分区注释、合理排列和清晰命名就很好读了，硬包多余 `subckt` 反而增加端口出错风险。
- **不能靠手工删 PEX 寄生网格假装后仿降阶**：后仿等效验证必须保留完整提取网表，或走专门的寄生降阶流程。

## 4. 深入参考与质检工具

| 场景 | 路径 |
|---|---|
| 拆分边界、MOS 参数保留清单、拓扑推断、命名与无源器件合并细则 | [references/rules-and-naming.md](references/rules-and-naming.md) |
| 分组建议、仿真比对核验步骤与清洗前后完整示例 | [references/examples-and-checklist.md](references/examples-and-checklist.md) |
| 纯只读网表质检脚本（Python 3 标准库、零写入、支持 text/json 输出） | [scripts/check_spectre_netlist.py](scripts/check_spectre_netlist.py) |
