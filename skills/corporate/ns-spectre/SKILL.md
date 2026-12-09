---
name: ns-spectre
description: 默认仿真技能：除非用户明确指定使用 ADE Maestro 或操作 Virtuoso GUI，所有电路仿真（单次摸底、独立 .scs、扫参、波形/指标提取与报错排查）默认优先使用本技能直接运行 Spectre。覆盖草稿/正式双模式目录、run.json 留痕、手写网表二阶参数处理与高频避坑。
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
- **前置环境速查**：
  - `spectre` 不在默认 `PATH` 时，通过站点环境脚本（`NOVOSENSE_EDA_ENV_SCRIPT`、`~/.bashrc.d/cadence.sh` 或 `.env` 中的 `VB_CADENCE_CSHRC` / `VB_SPECTRE_BIN`）加载；
  - 调用 `virtuoso_bridge` 的 Python 解释器可由 `head -n1 "$(command -v virtuoso-bridge)"` 直接获取（如 `/opt/virtuoso-bridge-lite/src/.venv/bin/python`），避免用系统旧版 `python3` 空试；若环境中缺少 `matplotlib`，优先用现成绘图工具或简洁 SVG/PNG 输出，勿陷入多轮手写绘图调试。

## 2. 双模式目录与长期运行红线

**严禁**把 `.raw` 大波形或临时网表直接写入工作区根目录、OA 设计库目录或原始 `raw/` 导出目录。按任务性质分两档运行：

### 模式 A：摸底草稿模式（`scratch`）——单次轻任务默认
适用于用户说“跑一下看看波形 / 摸个器件特性 / 小电路试探 / 临时排错”。
- **轻量直达**：最快跑通网表并输出波形/指标即可，不要为了单次看波形搭全套实验目录骨架；
- 所有临时网表、日志与 `.raw` **全部落在热盘** `<SIM_SCRATCH>/scratch/<run_id>/`，**不向工作区写入任何草稿文件**；
- 确认有长期复用价值时，再转入模式 B。

### 模式 B：正式实验模式（`experiment`）
适用于模块设计迭代、多 Corner/PVT 回归、对比版本、评审或后续出报告任务。物理拆分为 3 个目录（第一天划清未来 Git 白名单）：

```text
1) 工作区源码区（纯文本、无大文件 —— 未来直接纳入 Git）：
<workspace>/ai_sim/experiments/<模块或任务名>/
├── spec.yaml       # 可选极简规格（模块、@clv、指标与限值）
├── netlist/        # 网表与参数化模板（可按需分 dut/ tb/ runs/ va/）
└── scripts/        # 仿真驱动与指标提取脚本

2) 工作区运行记录区（不进 Git；一运行一独立目录，零并发冲突）：
<workspace>/ai_sim/runs/<run_id>/
├── run.json        # 原子写入的完整运行单（预期点集 + 依赖指纹 + 逐点状态与指标）
└── summary.md / *.png

3) 热仿真重数据区（默认可按策略回收，绝不混入工程师手动 ADE 目录）：
<SIM_SCRATCH>/<项目键>/<run_id>/
├── input.scs       # 当次实际执行的网表快照
├── spectre.raw/    # 原始 PSF 波形
└── spectre.out     # 完整仿真日志
```

- **`<SIM_SCRATCH>` 三级路由**：优先 `$NOVOSENSE_SIM_SCRATCH` → 其次公司默认 `/simulation/$USER/ai_sim` → 无 `/simulation` 或沙盒不可写时兜底 `0700` 权限的 `/tmp/novosense-analog-agent-$USER/sim`（并在 `run.json` 同时记录主机名与路径）。
- **`run_id` 与项目键**：`run_id` 用 UTC 秒级时间戳 + 16 位随机 hex（如 `20261209T081530Z-7f4c91a283bd605e`），原子 `mkdir` 占坑；`<项目键>` 取规范化项目根路径 SHA-256 前 16 位。
- **预期先于结果、重跑不覆盖**：启动前先落盘 `run.json`（含 `expected_points` 与判据限值），结案写临时文件后原子替换，逐点区分 `ok | non_converged | measure_invalid | spec_fail | not_run`；重跑开新 `run_id` 并用 `retry_of` 指回上次记录。
- **正式留档**：不靠热盘标记冒充永久归档；评审签核所需材料显式复制到 `<workspace>/ai_sim/evidence/<标签>/`（或项目受控区）并校验。

## 3. 标准执行流程（4 步）

1. **定模式 + 控输出**：单次看波形走 `scratch`，回归/留档走 `experiment`；网表中显式写 `save <关键信号>` 配合 `saveOptions options save=selected`。新网表先短时长烟测语法与收敛性，再放量跑长瞬态或并发。
2. **发起本地仿真**：使用已装 `virtuoso_bridge` 的 Python 环境调用 `SpectreSimulator`（或直接按规范命令调用 `spectre`）：

```python
from pathlib import Path
from virtuoso_bridge.spectre.runner import SpectreSimulator, spectre_mode_args

run_dir = Path("/simulation/<user>/ai_sim/<proj_key>/<run_id>")
sim = SpectreSimulator.local(
    spectre_args=spectre_mode_args("spectre"),  # 按授权可选 "aps" / "ax" / "mx"
    work_dir=run_dir,
    timeout=600,                                # 长瞬态或带噪仿真按需调大，如 3600
)
result = sim.run_simulation(
    Path("ai_sim/experiments/my_block/netlist/tb_top.scs"),
    params={"include_files": []},               # 含 Verilog-A 或子文件时填入路径列表
)
```

> 若 `~/.virtuoso-bridge/.env` 已配 `VB_REMOTE_HOST=localhost` 与 `VB_CADENCE_CSHRC`，优先用 `SpectreSimulator.from_env(spectre_args=..., work_dir=run_dir, timeout=...)`。

3. **严判成功并提取指标**：**唯一成功契约是 `result.ok`**（直接跑 `spectre` 时须同时检查退出码为 0 且 `spectre.out` 无 `ERROR`/收敛失败）。出现非零退出码、致命报错、语法错或收敛失败时，即使 `.raw` 有残留文件也不得视为成功。下游算指标优先用严格 PSF 读取接口（见 `references/psf-and-parallel.md`）。
4. **落盘并汇报**：正式模式原子更新 `run.json` 并输出摘要；向工程师明确汇报运行模式、网表来源（种子网表 vs 手写）、热盘路径、核心指标、逐点覆盖情况，以及是否使用了精度或二阶参数近似。

## 4. 高频避坑红线

1. **格式限制**：内置解析器仅支持默认 `output_format="psfascii"`，**不可**传 `psfbin`。
2. **总线键名转义**：保存 `DOUT\<0\>` 时，解析结果字典的键为原始 `r"DOUT\<0\>"`，不是 `"DOUT<0>"`。
3. **精度底线**：高精度瞬态、比较器、开关与环路仿真**禁止**用 `lx` / `vx`；`mx` 仅用于探索，验收须回 `aps` / `cx` / `ax`。
4. **瞬态噪声防百倍算力**：从 Maestro 拷贝 `tran` 行时务必检查并覆盖 `noiseruns=1`（Maestro 默认常为 `100`）。
5. **禁 CLI `-param` 与头后重声明**：用 Python 替换网表模板占位符并落盘新快照；不要在 `include` 头文件后再写 `parameters` 企图刷新已求值表达式。
6. **无原理图手写网表的二阶参数与尺寸边界**：
   - 有现成原理图时，优先复用历史导出的 `input.scs` 或无 GUI 跑 `si -batch -command nl` 拿到带真实 CDF 二阶参数的种子网表；
   - **确实没有原理图、必须手写网表时**：先查 PDK 模型卡是否为内置二阶计算的 wrapper `.subckt`（是则只需传 `w/l/nf/m`）；否则对 `as/ad/ps/pd` 优先借同 PDK 样本估算扩散区长度（或明示零结电容近似、仅看 DC/趋势），对先进工艺 LOD/WPE 参数（`sa/sb/sd/sca/scb/scc`）**绝不瞎猜，留空走模型默认典型值**；详见 `references/netlist-conventions.md`；
   - 每次跑完务必检查 `spectre.out` 是否存在模型越界/binning 警告（命中即视为尺寸非法）；最终 Sizing 定型必须回 Virtuoso 刷一次 CDF 回调并复核。

## 5. 按需参考资料

| 场景 | 读取文件 |
|---|---|
| 选择求解器精度档位、控 PSF 体积、配瞬态噪声、排查静默坑 | [references/solver-and-pitfalls.md](references/solver-and-pitfalls.md) |
| 严格校验读取 PSF 波形/工作点、批量并发 `run_parallel` / `parallel_pool` | [references/psf-and-parallel.md](references/psf-and-parallel.md) |
| 编写独立 `.scs` 网表、参数化模板与无原理图二阶参数处理 | [references/netlist-conventions.md](references/netlist-conventions.md) |
