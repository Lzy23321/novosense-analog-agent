---
name: ns-spectre-run
description: 本技能仅用于独立 Spectre 网表仿真与波形分析。写独立网表、调用 pdk_netlist_gen、spectre_run、spectre_batch 或用 sim_job 跟踪独立网表、向 fsched 集群投递或查询独立仿真作业、做瞬态/DC/AC/扫参/噪声/STB/PSS 等各类仿真以及提取波形指标、排查仿真错误等操作前先读本技能。凡涉及 Virtuoso 原理图/Symbol/版图读写、设计库管理、ADE Maestro 配置或运行、SOS 版本管理或查本机 Cadence 手册，无论当前 GUI 是否已打开，一律改用 ns-virtuoso-gui。
metadata:
  title: Spectre 独立仿真与波形分析
  category: sim-verify
  tier: core
---
# Spectre 独立仿真与波形分析

## 1. 什么时候用本技能、什么时候换别的

本技能**仅用于独立 Spectre 网表仿真与波形分析**。独立 `.scs` 的瞬态、DC、AC、扫参、噪声、STB、PSS 等各类仿真、波形测量和排错可直接在本机或 fsched 集群完成，无需打开 GUI、连接 SSH 或启动 Virtuoso Bridge。

严禁在 `bash` 中自行启动 `virtuoso -nograph`，也不要改用其他 Shell、Python 或临时脚本。独立器件网表用 `pdk_netlist_gen`，单份网表用 `spectre_run`，多份网表用 `spectre_batch`。操作原理图或从已有原理图导出网表时，切换到 `ns-virtuoso-gui`（默认走 `virtuoso_ensure_session` 后台静默托管 Xvfb，不碰用户桌面 GUI；仅用户明确要求操作已打开桌面 GUI 时才先调用 `virtuoso_check_connection`）。

凡涉及 Virtuoso 原理图/Symbol/版图读写、设计库管理、ADE Maestro 配置或运行、SOS 版本管理或查本机 Cadence 手册，**无论当前 GUI 是否已打开**，一律改用 `ns-virtuoso-gui`。

### 选择执行位置与跟踪方式

查集群用 `sim_environment`：`resources` 看分区、配额和已验证版本；`preflight` 按 `threads`/`queue`/`account` 预检。仅配 1 个集群版本可省 `spectre`，多版本必填；`ready` 只代表当前预检通过，不保证排队或许可证。轻量本机免查集群。

单网表多点扫描用 `spectre_run`，多份独立网表用 `spectre_batch` 限流。用户指定了本机/集群则严格遵守；未指定时按规模自判——轻量单点默认本机（`execution="local"`，免排队），大网表/长瞬态/多 Corner/MC 或大批量且站点已配集群时，先查 `sim_environment` 再走集群（`execution="cluster"`）。仅本机单次默认 `wait=true`，其余异步返回 `run_id`/`batch_id`，用 `sim_job` 跟踪或取消；超时不取消、状态未知不重投。

查今日任务用 `sim_job(action="list",period="today",view="summary")`。按 `engine` 区分来源，Maestro History 交给 `ns-virtuoso-gui`，不拆点重投。

涉及批次、后台或集群先读[作业与 fsched](references/cluster-fsched.md)（PSF 页仅用于后处理）。集群限本人同名账号，用 `spectre` 选版，禁传 `eda_profile`（仅本机用）或 `extra_args`（槽位受管），禁调 `qsub`/`qdel`。

## 2. 两种仿真模式（先定模式再动手）

大波形和临时网表放在仿真热盘，勿写入工作区根目录或 OA 设计库。在 `workspace-write`、`read-only` 等受限沙盒模式下，`bwrap` 的临时 `/tmp` 在每条命令结束时清空。「自动审查」和「完全权限」模式不经过 `bwrap`。所有模式下的跨步共享文件都不要放在 `/tmp`。

### 草稿模式（`mode: "scratch"`）——日常默认
适合“跑一个反相器看看波形”“摸一下管子特性”“临时排个错”这类没要求多 Corner 回归或留档的请求。
- **快准直达**：默认只跑 **1 个典型工作点**（比如 `tt`、单个典型负载），除非用户主动要求多个 Corner 或扫参；不要擅自加跑 `ss/ff` 或额外负载点。
- **不弄脏工作区**：`spectre_run` 会把 `input.scs`、`spectre.raw/`、`spectre.out` 和 `run.json` 全部写进外置热盘 `<userSimDir>/scratch/<run_id>/`，工作区零新增文件；画好的波形图也直接放在热盘 `<heavy_dir>/`（用 `present` 展示给用户即可，仅在用户要求保存到工程时再拷回工作区）。

### 正式实验模式（`mode: "experiment"`）——按需启用
只在用户明确要求**多 Corner/PVT 回归、版本对比、或出正式评审报告**时启用。文件自动分成三处：
- 工作区源码（纯文本，方便以后进 Git）：`<workspace>/ai_sim/experiments/<模块名>/`（`spec.yaml`、`netlist/`、`scripts/`）
- 工作区运行记录（一次一目录）：`<workspace>/ai_sim/runs/<run_id>/`（`spectre_run` 自动原子写入 `run.json`，可附 `summary.md` 和轻量图）
- 外置热盘重数据：`<userSimDir>/<项目键>/<run_id>/`（`input.scs`、`spectre.raw/`、`spectre.out`）
`spectre_run` 重跑时新开 `run_id` 并传 `retry_of` 指回上次记录；多点扫描传入 `expected_points` 提前冻结预期点集，防止少跑几点却误报 100% 通过。

## 3. 标准 4 步做法

1. **获取真实的 PDK 器件网表行**
   - 有现成的原理图种子网表且用户允许复用时，优先复用。需要新增 PDK 有源或无源器件（MOS、BJT、电阻、电容、二极管、电感等）时，先从当前 `cds.lib` 确认库名，用 `virtuoso_design_library` 查实际 Cell 名。
   - 批量调用 `pdk_netlist_gen`（用 `cds_lib` 指定工程 `cds.lib`，需要特定 Cadence 环境时可从工具列出的名称中选填 `eda_profile`），在隔离的临时库中用无界面 OCEAN 执行完整 CDF 回调，用 `si -batch` 导出真实实例行。直接使用返回的 `netlist_line`，避免手写时漏掉源漏面积和周长（`as/ad/ps/pd`）、分段或寄生参数。
   - 核对 `clamped_params`，向用户报告受影响的实例、参数、请求值和实际值，包括工艺最小尺寸钳位。若 `truncated` 为真，从 `netlist_path` 和 `report_path` 查完整网表及 CDF 回读记录。
2. **按网表数量选择仿真工具**
   - 单份主网表用 `spectre_run`：仅几十行以内的简单自包含临时电路可直接传 `netlist_content`；中大型电路、含多个 `subckt` / 相对 `include` 或需要反复调参迭代的电路，先写成 `.scs` 文件再传 `netlist_path`。用 `save <关键信号>` 和 `saveOptions options save=selected` 控制波形体积。
   - 复杂电路建议用 `subckt` 封装各功能模块（模块较大或需被多个测试网表复用时，可按需拆成独立 `.scs` 文件并用 `include` 组合），先验证关键模块再整机联调，修改后复测受影响模块和整机；不要原地改写正在运行中的引用文件。
   - 本机按工具参数说明中的已配置名称选择 `eda_profile`，用户未指定时省略，优先使用工程设置。名称不代表实际 Spectre 版本或许可证可用。指定的环境无效时先说明原因，勿自行换版。
   - 如果本机长仿真有较长时间不刷日志的求解阶段，可在 `spectre_run` 中把 `stall_timeout_sec` 调大或设为 `0`（总时长上限 `timeout_sec` 默认为 `0`，仍受站点上限约束）。
3. **怎么判断仿真真的成功了 + 后处理画图**
   - 异步任务先用 `sim_job` 查本次结果。逐个确认 `run_id` 对应的仿真终态为 `status: "ok"`，同步 `spectre_run` 还应返回 `ok: true`。报错后不要读取残留的 `.raw`。即使有波形，指标仍须逐点测量。
   - **波形和器件工作点**（含 AC、DC、短瞬态）优先用内置库，首次读取先看 [PSF 示例](references/psf-and-parallel.md)。用 `from virtuoso_bridge.spectre.psf import read_psf_ascii, result_file, scalar, vector, frequency_hz` 读取 PSF ASCII，无需手写解析器。缺键先核对分析名、文件和保存设置。
   - 用 `bash` 中的 `python3`（3.11，含 numpy、matplotlib、Pillow）从 `raw_dir` 读数、计算指标，用 `matplotlib(Agg)` 画图。可直接读写 `raw_dir` 和 `<heavy_dir>/`。
   - 长瞬态、大小未知或超限时，按上述示例用 `iter_psf_ascii` 按精确键和可选窗口逐点算指标，读完并确认无截断后再发布。画图只保留有界的极值预览。不要整文件读取、转列表或用 fast 绕过上限。
   - 提示：如果当前对话模型不支持图片输入，不要调用 `read_image` 去验收 PNG（会直接报错），用 Python 检查图像尺寸和关键数值指标，再用 `present` 把图呈给用户。
4. **简明汇报**
   说清执行位置、运行模式、任务或批次编号、网表来源（`pdk_netlist_gen` / 种子网表 / 手写理想器件）、核心指标、波形图路径，以及是否出现了 `clamped_params` 或 `pdk_warnings`。

**草稿示例（反相器）**

先用 `cds.lib` 和 `virtuoso_design_library` 查清库名和 Cell 名，替换下列占位符。参数名、尺寸和引脚名也要按实际器件核对。

```text
1) 调 pdk_netlist_gen(devices=[
     {instance_name:"MN0", lib:"<pdk_lib>", cell:"<nmos_cell>", params:{w:"1u", l:"180n"}, pin_nets:{D:"out",G:"in",S:"0",B:"0"}},
     {instance_name:"MP0", lib:"<pdk_lib>", cell:"<pmos_cell>", params:{w:"2u", l:"180n"}, pin_nets:{D:"out",G:"in",S:"vdd",B:"vdd"}}
   ]) -> 核对 clamped_params，取两条 netlist_line
2) 拼上 include 模型、电源激励、save 和 dc/tran，调 spectre_run(mode="scratch", netlist_content=...)
3) 用 python3 读 raw_dir，算 VTC/延时并用 matplotlib(Agg) 存 PNG 到 <heavy_dir>/inv.png，最后 present 展示
```

## 4. 常见问题与原因

1. **保持 `spectre_run` 默认 `output_format="psfascii"`**：内置解析器针对文本 PSF 设计，改成 `psfbin` 会读不出来。
2. **总线信号名带反斜杠**：网表里保存 `DOUT\<0\>` 时，解析出来的字典键是原始 `r"DOUT\<0\>"`，不是 `"DOUT<0>"`。
3. **别拿低精度档位做验收**：高精度瞬态、比较器、开关和环路别用 `lx` / `vx`；`mx` 适合快速摸底，正式看数回到 `spectre` / `aps` / `cx` / `ax`。
4. **瞬态噪声记得改 `noiseruns=1`**：从 Maestro 拷出来的 `tran` 语句常默认 `noiseruns=100`，直接跑会多花百倍时间。
5. **改参数别靠 `-param` 或在 `include` 后面重写 `parameters`**：Spectre 对头文件里的表达式求值时机敏感，直接生成新网表传给 `spectre_run` 最稳。
6. **找不到 `cds.lib`**：先确认会话绑定或显式传入 `cds_lib`。仍无法获得真实器件行时，请用户提供配置或已导出的网表，避免猜测器件参数。仿真后检查 `pdk_warnings`。

## 5. 深入参考（按需读取）

| 遇到什么问题再读 | 文件 |
|---|---|
| 批量清单、后台等待与取消、集群选队列、丢回执与 Host 重启 | [references/cluster-fsched.md](references/cluster-fsched.md) |
| 选求解器精度、控 PSF 体积、配瞬态噪声、排查静默坑 | [references/solver-and-pitfalls.md](references/solver-and-pitfalls.md) |
| 用 `virtuoso_bridge` 严格读取 PSF 波形与工作点、并发后处理 | [references/psf-and-parallel.md](references/psf-and-parallel.md) |
| 写独立 `.scs` 网表、参数化模板与无原理图二阶参数处理 | [references/netlist-conventions.md](references/netlist-conventions.md) |
