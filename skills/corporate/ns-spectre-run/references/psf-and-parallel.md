# PSF 严格解析与批量并行仿真参考

> 在需要精确读取标量/波形数据（防静默读错），或批量并发执行多组网表/工艺角/参数扫描时读取本文件。

## 1. 唯一仿真入口与结果结构

所有 Spectre 仿真（无论单次草稿还是批量 Corner/参数扫描）**统一通过 DSH 原生 `spectre_run` 工具执行**；`virtuoso_bridge.spectre.runner`（`SpectreSimulator` / `SpectrePool`）在纳芯微离线底座中已刻意禁用，避免绕过热盘隔离、`run.json` 审计与并发管控。

`spectre_run` 返回结构关键字段：

| 字段 | 说明 |
|---|---|
| `ok` / `status` | 仅当 `ok: true` 且 `status: "ok"` 时才算仿真成功；失败时不得信任目录内旧 `.raw` |
| `raw_dir` | 本次独立运行的外置热盘 `.raw` 结果目录路径 |
| `heavy_dir` | 本次运行的外置热盘重数据目录（含 `input.scs`、`spectre.out`、可存放后处理 PNG） |
| `run_id` / `run_json` | 原子落盘的运行记录编号与 `<workspace>/ai_sim/runs/<run_id>/run.json` 路径 |
| `pdk_warnings` / `errors` | 自动扫描出的 `ERROR` / `FATAL` 与 PDK 器件越界告警摘要 |

## 2. 严格校验 PSF 读取接口（推荐用于指标提取）

当下游自动计算增益、带宽、相位裕度、失调或工作点时，继续复用 `virtuoso_bridge.spectre.psf` 的严格只读解析接口，确保文件缺失、信号拼错或出现 `NaN`/`Inf` 时**立刻显式报错**：

```python
from pathlib import Path
from virtuoso_bridge.spectre.psf import (
    frequency_hz,
    read_psf_ascii,
    result_file,
    scalar,
    vector,
)

raw_dir = Path("<spectre_run 返回的 raw_dir>")

# 读取 AC 曲线（freq 严格实数递增；vout 为复数向量）
ac = read_psf_ascii(result_file(raw_dir, "ac.ac"))
freq = frequency_hz(ac)
vout = vector(ac, r"VOUT")

# 读取 DC 工作点标量（严格单个有限实数）
dc = read_psf_ascii(result_file(raw_dir, "dcOp.dc"))
gm = scalar(dc, r"M0:gm")
```

**接口约定**：
- `result_file(raw_psf, filename)`：要求在 `raw_psf` 目录树下**恰好匹配唯一文件**，找不到或多于一个均抛异常。
- `scalar` / `vector` / `frequency_hz`：不做模糊匹配或别名归一化，必须传入解析器发射的原始精确键名（含总线转义如 `r"DOUT\<0\>"`）。

## 3. 批量并行仿真与资源纪律

- **并发方式**：`spectre_run` 本身声明为并发安全（`isConcurrencySafe: true`），可在同一轮里并行发起多组 `spectre_run` 调用（每点传各自独立网表或内联 `netlist_content`），由 `novosense-sim` 自动分配独立 `run_id` 与外置热盘目录，互不覆盖。
- **克制并发度**：共享服务器和 License 资源有限，每批并发控制在 **2～4 路**，严禁一次性发起大量并发把本机 License 或 CPU 打满。
- **逐点记账防漏报**：启动前在 `spectre_run` 的 `expected_points`（或 `run.json`）写明全部预期点集，批量跑完后用 `python3` + `virtuoso_bridge.spectre.psf` 逐点核对 `ok` 与指标有效性，明确标注失败点与未跑点，绝不把 57/60 汇总成 100% 通过。
