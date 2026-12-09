# PSF 严格解析与批量并行仿真参考

> 在需要精确读取标量/波形数据（防静默读错），或批量并发执行多组网表/工艺角/参数扫描时读取本文件。

## 1. `SimulationResult` 返回结构

`sim.run_simulation(netlist, params)` 返回 `SimulationResult` 对象：

| 字段 | 说明 |
|---|---|
| `result.ok` | 布尔值，**唯一成功判据**。为 `False` 时不得信任 `result.data` |
| `result.data` | 默认解析后的波形与标量工作点字典；结构体工作点展平为 `"inst:param"`（如 `"M0:gm"`、`"M0:vth"`） |
| `result.errors` | 分类后的 `ERROR` / `FATAL` 报错摘要列表 |
| `result.metadata["output_dir"]` | 本地 `.raw` 结果目录路径 |
| `result.metadata["timings"]` | 执行与解析耗时统计 |

## 2. 严格校验 PSF 读取接口（推荐用于指标提取）

当下游自动计算增益、带宽、相位裕度、失调或工作点时，使用 `virtuoso_bridge.spectre.psf` 的严格接口，确保文件缺失、信号拼错或出现 `NaN`/`Inf` 时**立刻显式报错**：

```python
from pathlib import Path
from virtuoso_bridge.spectre.psf import (
    frequency_hz,
    read_psf_ascii,
    result_file,
    scalar,
    vector,
)

raw_dir = Path(result.metadata["output_dir"])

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

## 3. 批量并行仿真（`run_parallel` 与 `parallel_pool`）

### 3.1 固定批次：`run_parallel()`
适合已知全部 Corner / 扫描点清单的场景，调用结束后自动释放线程池：

```python
from pathlib import Path
from virtuoso_bridge.spectre.runner import SpectreSimulator, spectre_mode_args

sim = SpectreSimulator.local(
    spectre_args=spectre_mode_args("ax"),
    work_dir=Path("/simulation/<user>/ai_sim/<proj_key>/<run_id>"),
    timeout=1200,
)

tasks = [
    (Path("ai_sim/experiments/my_block/netlist/runs/run_tt.scs"), {}),
    (Path("ai_sim/experiments/my_block/netlist/runs/run_ff.scs"), {}),
    (Path("ai_sim/experiments/my_block/netlist/runs/run_ss.scs"), {}),
]
results = sim.run_parallel(tasks, max_workers=3)

for (netlist, _), res in zip(tasks, results):
    print(netlist.name, res.ok, res.errors)
```

### 3.2 动态提交：`parallel_pool()`
适合边跑边判断是否继续提交下一批任务的场景：

```python
with sim.parallel_pool(max_workers=4) as pool:
    f1 = pool.submit(Path("ai_sim/experiments/my_block/netlist/runs/run_ac.scs"), {})
    f2 = pool.submit(
        Path("ai_sim/experiments/my_block/netlist/runs/run_tran.scs"),
        {"include_files": ["ai_sim/experiments/my_block/netlist/va/ideal.va"]},
    )
    results = pool.wait_all([f1, f2])
```

## 4. 并发安全与资源纪律

- **目录隔离**：`run_parallel` 与 `parallel_pool` 会自动在 `work_dir` 下为每项任务创建 `<netlist-stem>__<run-id>/` 子目录，互不覆盖；同步单次调用 `run_simulation()` 直接使用 `work_dir`，每次单跑必须传入独立 `run_id` 目录。
- **克制并发度**：`max_workers` 代表同时启动的独立 Spectre 进程数（不是单进程 `+mt` 线程数）。共享服务器和 License 资源有限，默认控制在 **2～4**，严禁无上限并发。
- **逐点记账防漏报**：启动前在 `run.json` 写明全部 `expected_points`，批量跑完逐点核对 `res.ok` 与指标有效性，明确标注失败点与未跑点，绝不把 57/60 汇总成 100% 通过。
