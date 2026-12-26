# PSF 严格解析与批量并行仿真参考

> 在需要精确读取标量/波形数据（防静默读错），或批量并发执行多组网表/工艺角/参数扫描时读取本文件。

## 1. 唯一仿真入口与结果结构

独立网表用 `spectre_run`，一批独立网表用 `spectre_batch`。`virtuoso_bridge.spectre.runner`（`SpectreSimulator` / `SpectrePool`）在纳芯微离线底座中已刻意禁用，避免绕过热盘隔离、`run.json` 审计与并发管控。

`spectre_run` 返回结构关键字段：

| 字段 | 说明 |
|---|---|
| `ok` / `status` | 仅当 `ok: true` 且 `status: "ok"` 时才算仿真成功；失败时不得信任目录内旧 `.raw` |
| `raw_dir` | 本次独立运行的外置热盘 `.raw` 结果目录路径 |
| `heavy_dir` | 本次运行的外置热盘重数据目录（含 `input.scs`、`spectre.out`、可存放后处理 PNG） |
| `run_id` / `run_json` | 原子落盘的运行记录编号与 `<workspace>/ai_sim/runs/<run_id>/run.json` 路径 |
| `pdk_warnings` / `errors` | 自动扫描出的 `ERROR` / `FATAL` 与 PDK 器件越界告警摘要 |

## 2. 小文件与工作点的严格读取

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

# 按实际分析名和保存的信号选用下列片段，键名区分大小写。
# ac ac ... 生成 ac.ac，示例输出节点名为 out。
# 读取 AC 曲线（freq 严格实数递增；vout 为复数向量）
ac = read_psf_ascii(result_file(raw_dir, "ac.ac"))
freq = frequency_hz(ac)
vout = vector(ac, "out")

# dcOp dc 的节点电压和已保存的支路电流
dc = read_psf_ascii(result_file(raw_dir, "dcOp.dc"))
vout_dc = scalar(dc, "out")

# dcOpInfo info what=oppoint where=rawfile 的器件工作点
op = read_psf_ascii(result_file(raw_dir, "dcOpInfo.info"))
gm = scalar(op, "M1:gm")
gds = scalar(op, "M1:gds")
```

分析名、输出文件、器件层级和保存设置随网表变化。缺少 `M1:gm` 时先核对是否输出了器件工作点、实际文件和原始键名（可用 `list(op)[:20]` 预览）。仅有 `dcOp.dc` 不保证其中含有 MOS 工作点，缺失时不要填零。

**接口约定**：
- `result_file(raw_psf, filename)`：要求在 `raw_psf` 目录树下**恰好匹配唯一文件**，找不到或多于一个均抛异常。
- `scalar` / `vector` / `frequency_hz`：不做模糊匹配或别名归一化，必须传入解析器发射的原始精确键名（含总线转义如 `r"DOUT\<0\>"`）。

## 3. 大波形先选信号，逐点计算，最后画图

对长瞬态、AC 或 DC 扫描，先用 `result_file` 定位本次运行的单个文件。多点扫描按点逐个处理。大小未知、接近上限或遇到 `PsfLimitError` 时用 `iter_psf_ascii`，不要改用 fast、`read_text()`、`readlines()`、`list(iterator)` 或先转成完整 NumPy 数组。

- 普通读取和 fast 默认每次调用最多读 32 MiB，展开后最多 200 万个单元（包含扫描轴）。目录、嵌套和扁平 sweep 的所有已读文件共用额度。即使原文件很小，差分展开也可能超限。超限时 `parse_spectre_psf_ascii` 返回错误状态和 `errors`，其他读取入口抛出 `PsfLimitError`。不要把错误当作空结果继续验收。
- `iter_psf_ascii(path, keys, start=None, stop=None)` 每次选 1～64 个精确 TRACE 原名，例如 `[r"DOUT\<0\>", "VOUT"]`。返回的每一行自动带上真实扫描轴键（如 `time`、`freq`），`GROUP 1` 使用对应信号名。只支持单轴文本波形。单行上限 64 KiB，头部上限 4 MiB、10 万行。超长记录或不支持的格式应减少保存项、拆分仿真或检查文件。
- 可省略任一边界。窗口两端都包含，单位沿用原始轴。窗口之前的差分状态会保留，未首次出现的值为 `NaN`，复数保持原始相量。AC 要检查频率严格递增，并按指标显式取幅值或相位。空窗口、非有限值、缺键、点数不符或缺少 `END` 时标记测量无效。必须迭代到结束才发布指标，窗口只限制返回的点，仍会扫描整个文件。
- 把后处理放在独立 Python 进程，设置超时和内存上限。以下示例从窗口内每个原始点计算峰峰值和第一次上升沿交越时间。预览图按时间分成 1024 个区间，每段只保留极值，另保留首末点。不要用预览数据算指标。替换路径、文件名、键名、窗口和阈值后在 `bash` 中运行。

```bash
timeout 900s env OPENBLAS_NUM_THREADS=1 python3 -I -B - '<raw_dir>' '<heavy_dir>/out.png' <<'PY'
import math, resource, sys
from pathlib import Path

soft, hard = resource.getrlimit(resource.RLIMIT_AS)
cap = min(x for x in (soft, hard, 768 << 20) if x != resource.RLIM_INFINITY)
resource.setrlimit(resource.RLIMIT_AS, (cap, hard))

from virtuoso_bridge.spectre.psf import iter_psf_ascii, result_file
path = result_file(Path(sys.argv[1]), "tran.tran")
start, stop, level = 0.0, 5e-9, 0.9
bins = {}
first = prev = crossing = None
vmin, vmax = math.inf, -math.inf
for row in iter_psf_ascii(path, ["out"], start=start, stop=stop):
    t, v = row["time"], row["out"]
    if isinstance(v, complex) or not math.isfinite(v) or (prev and t <= prev[0]):
        raise ValueError("测量无效，请检查实数波形和时间轴")
    vmin, vmax = min(vmin, v), max(vmax, v)
    if prev and crossing is None and prev[1] < level <= v:
        crossing = prev[0] + (t - prev[0]) * (level - prev[1]) / (v - prev[1])
    prev = (t, v)
    first = first or prev
    i = min(1023, int(1024 * (t - start) / (stop - start)))
    lo, hi = bins.get(i, (prev, prev))
    bins[i] = (prev if v < lo[1] else lo, prev if v > hi[1] else hi)
if first is None or crossing is None:
    raise ValueError("窗口内没有数据或有效上升沿")
print({"vpp_V": vmax - vmin, "first_rising_s": crossing})

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
preview = sorted({first, prev} | {p for pair in bins.values() for p in pair})
fig, ax = plt.subplots()
ax.plot(*zip(*preview))
ax.set(xlabel="Time (s)", ylabel="Vout (V)")
fig.savefig(sys.argv[2])
plt.close(fig)
PY
```

超时、内存不足或进程非零退出时不要采信部分输出。先减少保存信号或缩短仿真，保留原始结果便于复查。仅在允许改变采样方式时使用 `strobeonly`，它可能漏掉窄脉冲。

## 4. 批量并行仿真与资源纪律

- 一份网表内部的扫描仍用 `spectre_run`。独立网表批量调用 `spectre_batch`，参考[集群与批次管理](cluster-fsched.md)。按可用资源和许可证设置 `max_parallel`、`core_budget` 和 `threads`，通过 `sim_job` 查询已登记批次，禁止为补进度重复提交。
- **逐点记账防漏报**：启动前在 `spectre_run` 的 `expected_points`（或 `run.json`）写明全部预期点集，批量跑完后用 `python3` + `virtuoso_bridge.spectre.psf` 逐点核对 `ok` 与指标有效性，明确标注失败点与未跑点，绝不把 57/60 汇总成 100% 通过。
