---
name: ns-spectre
description: 默认仿真技能：除非用户明确指定使用 ADE Maestro 或操作 Virtuoso GUI，所有电路仿真（单次摸底、独立 .scs、扫参、波形/指标提取与报错排查）默认优先使用本技能直接运行 Spectre。覆盖草稿/正式双模式目录、沙盒单命令闭环、手写网表二阶参数与高频避坑。
metadata:
  title: Spectre 独立网表仿真规范
  category: sim-verify
  tier: catalog
---
# Spectre 独立网表仿真规范

本技能用于在本机直接运行 `.scs` 网表并解析仿真结果，**无需启动 Virtuoso，无需 GUI，无需 SSH**。

## 1. 适用前提与默认路由

- **默认仿真入口**：只要用户**未明确指定**使用 ADE Maestro 或操作 Virtuoso GUI，所有仿真请求默认走本技能直接跑 Spectre，无需先探测 Virtuoso Bridge 或打开 Maestro。
- **不适用**：用户明确要求操作打开中的 Virtuoso 原理图、版图或 ADE Maestro 会话（改用 `ns-virtuoso`）；需把杂乱 ADE/PEX 原始网表清洗分层（改用 `ns-netlist-cleanup`）。
- **前置环境速查（1 步到位，勿盲试）**：
  - **Spectre 加载**：不在 `PATH` 时，优先 `source ~/.bashrc.d/cadence.sh`（或站点 `NOVOSENSE_EDA_ENV_SCRIPT` / `.env` 的 `VB_CADENCE_CSHRC`）加载；
  - **Python 解释器**（同时含 `numpy`、`matplotlib`、`virtuoso_bridge`）：按顺序选第一个存在的——① `$NOVOSENSE_SIM_PYTHON` → ② `$NOVOSENSE_BASE_DIR/runtime/python-sim/bin/python` → ③ `/var/tmp/novosense-dev-fasthub/python-sim/bin/python` → ④ `head -n1 "$(command -v virtuoso-bridge)"`。**严禁**用系统旧版 `python3` 盲试，**严禁**在缺少绘图库时手写逐像素 PNG 编码器或写脚本扫描 PNG 像素自检。

## 2. 双模式目录与沙盒运行红线

**严禁**把 `.raw` 大波形或临时网表直接写入工作区根目录、OA 设计库目录或原始 `raw/` 导出目录。

### ⚠️ 沙盒 `/tmp` 跨命令清空红线（必读）
DSH 默认 `workspace-write` 沙盒每次调用 `bash` 都会挂载**全新空 `/tmp`**，同时 `/simulation` 与 `/var/tmp` 在沙盒内可能为只读：
- **绝不要把跨多次 `bash` 命令读取的中间文件（如网表、日志、`.raw`）放在 `/tmp`**——命令一结束 `/tmp` 立刻清空；
- **标准闭环做法**：当 `<SIM_SCRATCH>` 不可写时，把「渲染网表 → 跑 `spectre` → 解析 PSF 算指标 → `matplotlib(Agg)` 画图」放在**同一条命令 / 同一个 Python 脚本调用**中，用 `/tmp/ns_sim_$$` 跑仿真并把轻量的波形图/摘要直接写回工作区输出路径（命令退出时 `.raw` 自动随 `/tmp` 释放，既不污染工作区又零跨步丢文件）。

### 模式 A：摸底草稿模式（`scratch`）——默认首选
适用于“跑一个反相器仿真 / 看一下瞬态波形 / 摸个器件特性 / 临时排错”等未明确要求多 Corner 回归或正式留档的请求。
- **克制、快准交付**：默认只跑 **1 个典型工作点**（除非用户主动指定多个 Corner/电压），1 次脚本跑通后直接交付指标与波形图；
- **严禁过度工程化**：本模式下**禁止**擅自扩跑多点 PVT 扫描、**禁止**在工作区创建 `ai_sim/experiments/`、`spec.yaml` 或 `README.md`；需要展示波形图时仅在工作区输出轻量结果（如 `ai_sim/scratch/<run_id>/waveform.png`）。

### 模式 B：正式实验模式（`experiment`）——仅按需启用
**仅当**用户明确要求多 Corner/PVT 回归、对比多个设计版本、或留档用于评审报告时启用。物理拆分为 3 个目录：
1. **工作区源码区**（纯文本、未来入 Git）：`<workspace>/ai_sim/experiments/<模块名>/`（`spec.yaml`、`netlist/`、`scripts/`）
2. **工作区运行记录区**（一运行一目录、不入 Git）：`<workspace>/ai_sim/runs/<run_id>/`（原子写入 `run.json` + `summary.md` / `*.png`）
3. **热仿真重数据区**：`<SIM_SCRATCH>/<项目键>/<run_id>/`（优先 `$NOVOSENSE_SIM_SCRATCH` → `/simulation/$USER/ai_sim`；若沙盒不可写，按上方“单命令 `/tmp` 闭环”执行，仅保留轻量记录与图在 `runs/<run_id>/`）。
- **`run_id` 与覆盖规则**：UTC 秒级时间戳 + 16 位随机 hex（如 `20261209T081530Z-7f4c91a283bd605e`）；启动前先写预期点集与限值，结案原子替换 `run.json`，逐点区分 `ok | non_converged | measure_invalid | spec_fail | not_run`；重跑开新 `run_id` 并用 `retry_of` 指回上次。

## 3. 标准执行流程（4 步）

1. **定模式 + 控输出**：未明示回归/留档一律走 `scratch` 单点直达；网表显式写 `save <关键信号>` 与 `saveOptions options save=selected`。
2. **单命令闭环跑仿真与后处理**：用上述 Python 解释器在一次调用中完成「网表生成 → `SpectreSimulator.local`（或直接 `spectre -format psfascii`）→ 解析 PSF → `matplotlib(Agg)` 出图」：

```python
from pathlib import Path
from virtuoso_bridge.spectre.runner import SpectreSimulator, spectre_mode_args

sim = SpectreSimulator.local(
    spectre_args=spectre_mode_args("spectre"),  # 按授权可选 "aps" / "ax" / "mx"
    work_dir=Path("/tmp/ns_sim_run"),           # 单次调用内闭环，完成后自动释放 .raw
    timeout=600,
)
result = sim.run_simulation(Path("tb_top.scs"), params={"include_files": []})
assert result.ok, result.errors
```

3. **严判成功**：**唯一成功契约是 `result.ok`**（或退出码 0 且 `spectre.out` 无 `ERROR`/收敛失败）。切勿在报错后拿残留 `.raw` 当成功结果。
4. **简明汇报**：汇报运行模式、网表来源（种子网表 vs 手写）、核心指标、波形图路径，以及是否使用了精度或二阶参数近似。

## 4. 高频避坑红线

1. **格式限制**：内置解析器仅支持默认 `output_format="psfascii"`，**不可**传 `psfbin`。
2. **总线键名转义**：保存 `DOUT\<0\>` 时，解析结果字典键为原始 `r"DOUT\<0\>"`，不是 `"DOUT<0>"`。
3. **精度底线**：高精度瞬态、比较器、开关与环路仿真**禁止**用 `lx` / `vx`；`mx` 仅用于探索，验收须回 `aps` / `cx` / `ax`。
4. **瞬态噪声防百倍算力**：从 Maestro 拷贝 `tran` 行务必覆盖 `noiseruns=1`（Maestro 默认常为 `100`）。
5. **禁 CLI `-param` 与头后重声明**：用 Python 替换模板占位符生成新 `.scs`；不在 `include` 头文件后再写 `parameters` 企图刷新已求值表达式。
6. **无原理图手写网表的二阶参数与尺寸边界**：
   - 有现成原理图且用户未禁止复用时，优先复用历史 `input.scs` 或无 GUI 跑 `si -batch -command nl` 拿到带真实 CDF 二阶参数的种子网表；
   - 必须手写网表时：先看 PDK 模型卡是否为内置二阶计算的 wrapper `.subckt`（是则只需传 `w/l/nf/m`）；否则对 `as/ad/ps/pd` 优先按同 PDK 样本估算（或明示零结电容近似、仅看 DC/趋势），对先进工艺 LOD/WPE 参数（`sa/sb/sd/sca/scb/scc`）**绝不瞎猜，留空走模型默认典型值**；详见 `references/netlist-conventions.md`；
   - 每次跑完务必检查 `spectre.out` 的模型越界/binning 警告；最终 Sizing 定型必须回 Virtuoso（或 `ocean -nograph`）刷 CDF 回调复核。

## 5. 按需参考资料

| 场景 | 读取文件 |
|---|---|
| 选择求解器精度档位、控 PSF 体积、配瞬态噪声、排查静默坑 | [references/solver-and-pitfalls.md](references/solver-and-pitfalls.md) |
| 严格校验读取 PSF 波形/工作点、批量并发 `run_parallel` / `parallel_pool` | [references/psf-and-parallel.md](references/psf-and-parallel.md) |
| 编写独立 `.scs` 网表、参数化模板与无原理图二阶参数处理 | [references/netlist-conventions.md](references/netlist-conventions.md) |
