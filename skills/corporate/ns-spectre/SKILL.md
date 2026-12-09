---
name: ns-spectre
description: 当需要脱离 Virtuoso GUI 直接运行 Spectre（.scs）网表仿真、批量并发扫参、解析 PSF ASCII 波形或排查 Spectre 仿真报错/精度/体积问题时使用本技能。覆盖本地调用、草稿/正式双模式目录、run.json 留痕、结果校验与常见避坑；若需操作 Virtuoso GUI 或 ADE Maestro，请使用 ns-virtuoso。
metadata:
  title: Spectre 独立网表仿真规范
  category: sim-verify
  tier: catalog
---
# Spectre 独立网表仿真规范

本技能用于在本机直接运行 `.scs` 网表并解析仿真结果，**无需启动 Virtuoso，无需 GUI，无需 SSH**。

## 1. 适用前提与边界

- **适用**：已有独立 `.scs` 网表（或模板），需执行 DC / AC / Tran / Noise / PSS / Pnoise 仿真、批量扫参或自动提取指标。
- **不适用**：需操作打开中的 Virtuoso 原理图、版图或 ADE Maestro 会话（改用 `ns-virtuoso`）；需把杂乱 ADE/PEX 原始网表清洗分层（改用 `ns-netlist-cleanup`）。
- **前置检查**：先确认本机 Spectre 可执行环境就绪；`virtuoso-bridge status` 即使提示 Virtuoso 未运行，只要 Spectre 可用即可直接仿真。若 `spectre` 不在默认 `PATH`，通过站点环境脚本（`NOVOSENSE_EDA_ENV_SCRIPT` 或 `.env` 中的 `VB_CADENCE_CSHRC` / `VB_SPECTRE_BIN`）加载。

## 2. 双模式目录与长期运行红线

**严禁**把 `.raw` 大波形或临时网表直接写入工作区根目录、OA 设计库目录或原始 `raw/` 导出目录。按任务性质分两档运行：

### 模式 A：摸底草稿模式（`scratch`）
适用于一次性器件特性扫描、小电路试探、临时排错。
- 所有临时网表、日志与 `.raw` **全部落在热盘** `<SIM_SCRATCH>/scratch/<run_id>/`，**不向工作区写入任何草稿文件**；
- 聊天中直接汇报精炼结论；确认有长期复用价值时再转入模式 B。

### 模式 B：正式实验模式（`experiment`）
适用于模块设计迭代、多 Corner/PVT 回归、评审或后续出报告任务。物理拆分为 3 个目录（第一天划清未来 Git 白名单）：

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

- **`<SIM_SCRATCH>` 三级路由**：优先 `$NOVOSENSE_SIM_SCRATCH` → 其次公司默认 `/simulation/$USER/ai_sim` → 无 `/simulation` 时兜底 `0700` 权限的 `/tmp/novosense-analog-agent-$USER/sim`（并在 `run.json` 同时记录主机名与路径）。
- **`run_id` 与项目键**：`run_id` 用 UTC 秒级时间戳 + 16 位随机 hex（如 `20261209T081530Z-7f4c91a283bd605e`），原子 `mkdir` 占坑；`<项目键>` 取规范化项目根路径 SHA-256 前 16 位。
- **预期先于结果、重跑不覆盖**：启动前先落盘 `run.json`（含 `expected_points` 与判据限值），结案写临时文件后原子替换，逐点区分 `ok | non_converged | measure_invalid | spec_fail | not_run`；重跑开新 `run_id` 并用 `retry_of` 指回上次记录。
- **正式留档**：不靠热盘标记冒充永久归档；评审签核所需材料显式复制到 `<workspace>/ai_sim/evidence/<标签>/`（或项目受控区）并校验。

## 3. 标准执行流程（4 步）

1. **定模式 + 控输出**：判定 `scratch` 或 `experiment`；网表中显式写 `save <关键信号>` 配合 `saveOptions options save=selected`。新网表先短时长烟测语法与收敛性，再放量跑长瞬态或并发。
2. **发起本地仿真**：使用已装 `virtuoso_bridge` 的 Python 环境调用 `SpectreSimulator`：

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

3. **严判成功并提取指标**：**唯一成功契约是 `result.ok`**。出现非零退出码、致命报错、语法错或收敛失败时，即使 `.raw` 有残留文件也不得视为成功。失败先看 `result.errors` 与 `spectre.out` 末尾定位根因；下游算指标优先用严格 PSF 读取接口（见 `references/psf-and-parallel.md`）。
4. **原子落盘并汇报**：正式模式原子更新 `run.json` 并输出摘要；向工程师明确汇报运行模式、网表路径、热盘路径、核心指标、逐点覆盖情况，以及是否使用了精度折中。

## 4. 高频避坑红线

1. **格式限制**：内置解析器仅支持默认 `output_format="psfascii"`，**不可**传 `psfbin`。
2. **总线键名转义**：保存 `DOUT\<0\>` 时，解析结果字典的键为原始 `r"DOUT\<0\>"`，不是 `"DOUT<0>"`。
3. **精度底线**：高精度瞬态、比较器、开关与环路仿真**禁止**用 `lx` / `vx`；`mx` 仅用于探索，验收须回 `aps` / `cx` / `ax`。
4. **瞬态噪声防百倍算力**：从 Maestro 拷贝 `tran` 行时务必检查并覆盖 `noiseruns=1`（Maestro 默认常为 `100`）。
5. **禁 CLI `-param` 与头后重声明**：用 Python 替换网表模板占位符并落盘新快照；不要在 `include` 头文件后再写 `parameters` 企图刷新已求值表达式。
6. **手写网表二阶参数与 PDK 尺寸边界**：纯手写网表（仅 `w/l/nf/m`）只用于前期趋势摸底，必须标明未含 CDF 回调二阶参数；需精准对标前仿时，先借 Virtuoso 导出一次基准“种子网表”；每次跑完务必检查 `spectre.out` 是否存在模型越界/binning 警告（命中即视为尺寸非法）；最终 Sizing 定稿必须回 Virtuoso 刷一次 CDF 回调并回读核对。

## 5. 按需参考资料

| 场景 | 读取文件 |
|---|---|
| 选择求解器精度档位、控 PSF 体积、配瞬态噪声、排查静默坑 | [references/solver-and-pitfalls.md](references/solver-and-pitfalls.md) |
| 严格校验读取 PSF 波形/工作点、批量并发 `run_parallel` / `parallel_pool` | [references/psf-and-parallel.md](references/psf-and-parallel.md) |
| 编写独立 `.scs` 网表（DC/AC/Tran/PSS/Pnoise 与模板参数化） | [references/netlist-conventions.md](references/netlist-conventions.md) |
