# Spectre 求解器模式、输出控制与常见避坑指南

> 仅在需要选择精度档位、压缩波形体积、配置瞬态噪声或排查静默异常时读取本文件。

## 1. 求解器模式与精度权衡

通过 `spectre_run` 的 `solver_mode` 参数选择精度档位（标准受控入口支持 `spectre` / `aps` / `ax` / `cx` / `mx`；若确需特殊标志再配合 `extra_args`）。**不会在缺少授权时自动回退**，首次使用新模式前请用小网表确认本机 License 可用。

| `mode` | 传入参数 | 许可证类型 | 典型定位 |
|---|---|---|---|
| `"spectre"` | 无 | 经典 Spectre | 基准兜底，对 License 要求最低 |
| `"aps"` | `+aps` | APS | 高精度参考 / 签核基准 |
| `"x"` | `+x` | Spectre X | 显式启用 Spectre X 默认设置 |
| `"cx"` | `+preset=cx +mt` | Spectre X | 严苛混合信号 / 强刚性环路签核 |
| `"ax"` | `+preset=ax +mt` | Spectre X | 日常主力：兼顾速度与高精度 |
| `"mx"` | `+preset=mx +mt` | Spectre X | 快速探索与大批量 Corner 扫描（精度略有放宽） |
| `"lx"` | `+preset=lx +mt` | Spectre X | 仅限小信号线性 AC / 粗略 DC；**禁止用于高精度瞬态** |
| `"vx"` | `+preset=vx +mt` | Spectre X | 仅限连通性/直流收敛烟测；**禁止用于指标验证** |

**通用原则**：
- 含比较器、锁存器、弱信号放大、开关电容或非线性反馈环路的瞬态仿真，对 `reltol` 极度敏感，严禁使用 `lx` / `vx`。
- 用 `mx` 做快速探索后，最终验收和报告数据必须切回 `aps` / `cx` / `ax` 复核。

## 2. 控制 PSF 输出体积

默认保存全部节点和全部求解时间步时，长瞬态仿真极易产出上百 MB 乃至 GB 级 PSF ASCII 文件。优先使用以下手段控容：

### 2.1 显式 `save` + `save=selected`
```spectre
save VIN VOUT I_CORE.VREF
saveOptions options save=selected
```
- 正式仿真与批量扫描**始终使用 `save=selected`**，仅保留关心的 5～30 个核心节点/电流；避免默认的 `save=allpub`。

### 2.2 周期采样场景用 `strobeoutput=strobeonly`
当只需按固定周期取点（例如周期采样电路、稳定后按周期读值、频谱分析）时：
```spectre
tran tran stop=t_end maxstep=5p strobeperiod=1/Fs strobeoutput=strobeonly
```
- `strobeoutput=strobeonly`：仅保存选通采样点，文件体积可缩小 2～3 个数量级。
- **避坑**：`strobeoutput=all` 表示“连续波形 + 选通采样”，体积最大，且在部分 Spectre 版本的 `psfascii` 输出里只会写出连续波形。调试需要连续细节时再切回连续输出。

### 2.3 保持 `output_format="psfascii"`
- 当前内置解析器仅支持 `psfascii`，**不可传入 `psfbin`**，否则 Python 侧无法读取 `.raw` 目录。控容请靠 `save=selected` 与 `strobeonly`。

## 3. 瞬态噪声（`tranNoise=yes`）配置要点

`tran` 分析默认是无噪声的确定性仿真；需评估时域热噪声 / 1/f 噪声时显式开启：

```spectre
tran tran stop=t_end maxstep=5p \
    tranNoise=yes noisefmax=50G noiseseed=1 noisetmin=0 binnum=16 noiseruns=1 \
    annotate=status
```

| 参数 | 作用 | 推荐设置与避坑 |
|---|---|---|
| `noisefmax` | 噪声积分上限频率 | 取关心最高带宽或时钟频率的数倍；过高会显著拖慢仿真 |
| `noiseseed` | 随机数种子 | 单次复现固定为整数（如 `1`） |
| `noisetmin` | 开始注入噪声时刻 | 可设为启动稳定之后，跳过上电瞬态 |
| `noiseruns` | 随机种子重复次数 | **务必显式设为 `1`**（除非明确做蒙特卡洛统计）。Maestro 拷贝网表常自带 `noiseruns=100`，会消耗 **100 倍**算力 |

## 4. 仿真加速的一般规律

- **缩短有效仿真窗口**：先确认建立时间与稳态周期，只跑必要时长，避免盲目拉长 `stop`。
- **Verilog-A 行为替换边界**：仅在替换**规模较大（几十只以上 MOS）且实例数很少（1～2 个）**的子模块时通常有净加速；若把**小单元（< 20 只 MOS）且大量并发实例化**的模块换成含 `@(cross())` / `transition()` 的 Verilog-A，事件队列开销反而可能变慢。
- **修改 `maxstep` / 容差后必复核**：任何提速设置都必须在关键工作点上与高精度基线对照误差。

## 5. 高频静默避坑清单

1. **禁止用 CLI `-param X=Y` 传参**：部分 Spectre 版本会误判为第二个输入网表并报 `SPECTRE-132`。一律通过 Python 修改网表副本中的 `parameters` 行或占位符。
2. **禁止在 `include` 之后靠重声明覆盖上游依赖表达式**：若头文件内有 `parameters A=1 B=A*2`，主网表在 `include` 后写 `parameters A=4` 时 `B` 往往保持旧值 `2`。应复制头文件到运行目录并改写原定义行。
3. **长仿真及时调大 `timeout`**：默认 `timeout=600` 秒；带噪长瞬态、后仿或 CPU 争用时容易误判超时（此时 `spectre.out` 可能仍在推进），请按需调大至 `1800`～`3600` 秒。
4. **总线信号键名保留反斜杠**：网表保存 `BUS\<0\>` 时，解析字典键为 `r"BUS\<0\>"`，直接查 `"BUS<0>"` 会报 `KeyError`。
