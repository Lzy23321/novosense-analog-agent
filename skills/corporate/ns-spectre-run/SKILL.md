---
name: ns-spectre-run
description: 默认仿真技能：只要用户想跑电路仿真、做瞬态/DC/AC/扫参、验证反相器或子电路、查波形指标或排错，在写网表或调用 spectre_run 之前都先读本技能。覆盖何时用草稿模式单点直达、如何先用 pdk_netlist_gen 拿真实 PDK 器件参数、用统一 python3 解析波形与避坑。若用户明确要求操作打开中的 Virtuoso GUI 或 ADE Maestro，请改用 ns-virtuoso-gui。
metadata:
  title: Spectre 独立仿真与波形分析
  category: sim-verify
  tier: core
---
# Spectre 独立仿真与波形分析

日常做电路仿真（单次摸底、独立 `.scs` 验证、参数扫描、提取指标与画波形），直接在本机跑 Spectre 即可，不需要打开 Virtuoso GUI，也不用连 SSH 或 Virtuoso Bridge daemon。

## 1. 什么时候用本技能、什么时候换别的

- **默认首选本技能**：用户只要没明确说“去改打开中的 Virtuoso 原理图/版图”或“用 ADE Maestro 跑”，一律走本技能。
- **改用其他技能**：需要读写正在运行的 Virtuoso 原理图/Symbol/版图或 Maestro 会话 → `ns-virtuoso-gui`；需要把杂乱的 ADE/PEX 原始网表整理成干净分层网表 → `ns-netlist-cleanup`。

## 2. 两种仿真模式（先定模式再动手）

不要把 `.raw` 大波形或临时网表直接塞进工作区根目录、OA 设计库目录或 `/tmp`（沙盒里的 `/tmp` 每次命令结束就会清空，跨步读不到文件）。

### 草稿模式（`mode: "scratch"`）——日常默认
适合“跑一个反相器看看波形”“摸一下管子特性”“临时排个错”这类没要求多 Corner 回归或留档的请求。
- **快准直达**：默认只跑 **1 个典型工作点**（比如 `tt`、单个典型负载），除非用户主动要求多个 Corner 或扫参；不要擅自加跑 `ss/ff` 或额外负载点。
- **不弄脏工作区**：`spectre_run` 会把 `input.scs`、`spectre.raw/`、`spectre.out` 和 `run.json` 全部写进外置热盘 `<userSimDir>/scratch/<run_id>/`，工作区零新增文件；画好的波形图也直接放在热盘 `<heavy_dir>/`（用 `present` 展示给用户即可，仅在用户要求保存到工程时再拷回工作区）。

### 正式实验模式（`mode: "experiment"`）——按需启用
只在用户明确要求**多 Corner/PVT 回归、版本对比、或出正式评审报告**时启用。文件自动分成三处：
- 工作区源码（纯文本，方便以后进 Git）：`<workspace>/ai_sim/experiments/<模块名>/`（`spec.yaml`、`netlist/`、`scripts/`）
- 工作区运行记录（一次一目录）：`<workspace>/ai_sim/runs/<run_id>/`（`spectre_run` 自动原子写入 `run.json`，可附 `summary.md` 和轻量图）
- 外置热盘重数据：`<userSimDir>/<项目键>/<run_id>/`（`input.scs`、`spectre.raw/`、`spectre.out`）
重跑新开 `run_id` 并传 `retry_of` 指回上次记录；多点扫描传入 `expected_points` 提前冻结预期点集，防止少跑几点却误报 100% 通过。

## 3. 标准 4 步做法

1. **先拿真实的 PDK 器件网表行（别裸手写 MOS 管）**
   - 如果已有现成原理图种子网表且用户未禁止复用，优先复用；
   - 如果需要从零搭 PDK 管子（如 `smic18mmrf/n18`、`p18`），**先调一次 `pdk_netlist_gen`** 把整批管子一次性传进去。手写 `MM0 (out in 0 0) n18 w=1u l=180n` 会漏掉 PDK CDF 算出来的 `as/ad/ps/pd` 源漏结电容，瞬态延时会明显偏乐观，还可能漏掉工艺最小尺寸钳位。
   - 拿到返回结果后，核对一下 `clamped_params`——如果 PDK 把尺寸钳位了，务必在汇报里告诉用户。
2. **用 `spectre_run` 受控跑仿真**
   - 拼好完整网表（写上 `save <关键信号>` 和 `saveOptions options save=selected` 控制波形体积），传给 `spectre_run`（草稿模式可直接用 `netlist_content` 内联传入，连临时 `.scs` 文件都不用在工作区建）。
   - 如果长仿真有较长时间不刷日志的求解阶段，可以把 `stall_timeout_sec` 调大或设为 `0`（总墙钟 `timeout_sec` 默认 `0` 不限时长）。
3. **怎么判断仿真真的成功了 + 后处理画图**
   - 只有 `spectre_run` 返回 `ok: true` 且 `status: "ok"` 才算真成功；报错后目录里可能还留着旧 `.raw`，不要误读。
   - 直接在 `bash` 里用默认 `python3`（底座已自带 Python 3.11 + `numpy` / `matplotlib` / `Pillow` + `virtuoso_bridge`）读取 `raw_dir` 里的 PSF 波形，算指标并用 `matplotlib(Agg)` 画图。因为当前会话已自动放行热盘目录，直接读写 `raw_dir` 和 `<heavy_dir>/` 即可。
   - 提示：如果当前对话模型不支持图片输入，不要调用 `read_image` 去验收 PNG（会直接报错），用 Python 检查图像尺寸和关键数值指标，再用 `present` 把图呈给用户。
4. **简明汇报**
   说清运行模式、网表来源（`pdk_netlist_gen` / 种子网表 / 手写）、核心指标、波形图路径，以及是否出现了 `clamped_params` 或 `pdk_warnings`。

**端到端简短示例（草稿反相器）**：
```text
1) 调 pdk_netlist_gen(devices=[
     {instance_name:"MN0", lib:"smic18mmrf", cell:"n18", params:{w:"1u", l:"180n"}, pin_nets:{D:"out",G:"in",S:"0",B:"0"}},
     {instance_name:"MP0", lib:"smic18mmrf", cell:"p18", params:{w:"2u", l:"180n"}, pin_nets:{D:"out",G:"in",S:"vdd",B:"vdd"}}
   ]) -> 拿到带真实 as/ad/ps/pd 的 MN0/MP0 语句
2) 拼上 include 模型、电源激励、save 和 dc/tran，调 spectre_run(mode="scratch", netlist_content=...)
3) 用 python3 读 raw_dir（可 import virtuoso_bridge.spectre 复用 PSF 解析器），算 VTC/延时并用 matplotlib(Agg) 存 PNG 到 <heavy_dir>/inv.png，最后 present 展示
```

## 4. 常见问题与原因

1. **保持默认 `output_format="psfascii"`**：内置解析器针对文本 PSF 设计，改成 `psfbin` 会读不出来。
2. **总线信号名带反斜杠**：网表里保存 `DOUT\<0\>` 时，解析出来的字典键是原始 `r"DOUT\<0\>"`，不是 `"DOUT<0>"`。
3. **别拿低精度档位做验收**：高精度瞬态、比较器、开关和环路别用 `lx` / `vx`；`mx` 适合快速摸底，正式看数回到 `spectre` / `aps` / `cx` / `ax`。
4. **瞬态噪声记得改 `noiseruns=1`**：从 Maestro 拷出来的 `tran` 语句常默认 `noiseruns=100`，直接跑会多花百倍时间。
5. **改参数别靠 `-param` 或在 `include` 后面重写 `parameters`**：Spectre 对头文件里的表达式求值时机敏感，直接生成新网表传给 `spectre_run` 最稳。
6. **实在没有 `cds.lib` 被迫手写器件时**：先进工艺的 LOD/WPE 参数（`sa/sb/sd/sca/scb/scc`）留空走模型默认典型值，不要瞎填；跑完务必看 `spectre_run` 返回的 `pdk_warnings`。

## 5. 深入参考（按需读取）

| 遇到什么问题再读 | 文件 |
|---|---|
| 选求解器精度、控 PSF 体积、配瞬态噪声、排查静默坑 | [references/solver-and-pitfalls.md](references/solver-and-pitfalls.md) |
| 用 `virtuoso_bridge` 严格读取 PSF 波形与工作点、并发后处理 | [references/psf-and-parallel.md](references/psf-and-parallel.md) |
| 写独立 `.scs` 网表、参数化模板与无原理图二阶参数处理 | [references/netlist-conventions.md](references/netlist-conventions.md) |
