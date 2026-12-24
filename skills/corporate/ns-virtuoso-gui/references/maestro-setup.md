# Maestro 配置写入（Test / 分析 / 变量 / Corner，Python API）

> **动手前先看清现有配置**：接手已有 Maestro 时，先绑定已打开的目标 Editing 会话并核对焦点，仅在专用实例按需开窗。调用一次 `client.maestro.snapshot()` 一把看清现有 Test/DUT/变量/分析/输出/Corner（详见 [maestro-snapshot-and-results.md](maestro-snapshot-and-results.md)），不要 `cat active.state` 或盲猜 `maeGetTests`。

## 写入设置：测试

`maestro/writer.py`

| Python | SKILL | 说明 |
|--------|-------|-------------|
| `client.maestro.create_test(test, *, lib, cell, view="schematic", simulator="spectre", session="")` | `maeCreateTest` | 创建测试 |
| `client.maestro.set_design(test, *, lib, cell, view="schematic", session="")` | `maeSetDesign` | 更改现有测试的 DUT |

```python
client.maestro.create_test("TRAN2", lib="myLib", cell="myCell")
client.maestro.set_design("TRAN2", lib="myLib", cell="newCell")
```

## 写入设置：分析

| Python | SKILL | 说明 |
|--------|-------|-------------|
| `client.maestro.set_analysis(test, analysis, *, enable=True, options="", session="")` | `maeSetAnalysis` | 启用或禁用分析，设置分析选项 |
| `client.maestro.inspect_analysis(test, analysis, *, session="", timeout=5.0)` | `maeGetAnalysis`、`asiGetAnalysisSimFieldList` 等 | 只读查询配置、启用状态、当前候选字段和独立选项 |

```python
client.maestro.set_analysis("TRAN2", "tran", session=session,
                            options='(("stop" "60n") ("errpreset" "conservative"))')

# IC26.1 / Spectre，每十倍频程 20 点。只写 dec 可能仍在 Automatic 模式。
client.maestro.set_analysis(
    "TRAN2", "ac", session=session,
    options='(("start" "1") ("stop" "10G") ("incrType" "Logarithmic") '
            '("stepTypeLog" "Points Per Decade") ("dec" "20"))',
)
ac = client.maestro.inspect_analysis("TRAN2", "ac", session=session)
print(ac["enabled"], ac["configured"]["incrType"], ac["sim_fields"].get("dec"))

client.maestro.set_analysis("TRAN2", "tran", enable=False, session=session)
```

启用分析并写入选项返回 `t` 后，Bridge 尝试回读一次。stderr 只提示本次选项的可见偏差或回读失败，保留原返回值，不自动补写。查完整配置看 `configured`，查字段可选值看 `field_choices`。当前 ASI 候选见 `sim_fields`，独立分析选项见 `options`。选择器可能不以同名字段写入网表。IC26.1 下 STB 的 `probe` 格式值可为空，`probelist` 仍可产生有效的 `probe`。要确认实际执行效果，按本次 History 查网表、日志和 PSF，设计点数与扫频点数分开看。

按当前实例的安装版本查 ADE Explorer 手册，可用 `eda_api(product="virtuoso", action="search", instance_id=instance_id, query="Explorer AC analysis Points Per Decade")`。IC26.1 的对应章节为 *Setting up AC Analysis for Spectre*。查接口定义用同一产品、实例和 `action="describe", symbol="asiGetAnalysisSimFieldList"`。Bridge 自身签名用 `eda_api(product="bridge", action="describe", symbol="client.maestro.inspect_analysis")`。

## 写入设置：输出与指标

| Python | SKILL | 说明 |
|--------|-------|-------------|
| `client.maestro.add_output(name, test, *, output_type="", signal_name="", expr="", session="")` | `maeAddOutput` | 添加波形输出或表达式输出 |
| `client.maestro.set_spec(name, test, *, lt="", gt="", session="")` | `maeSetSpec` | 设置判定通过或失败的指标 |

```python
# Waveform output
client.maestro.add_output("OutPlot", "TRAN2", output_type="net", signal_name="/OUT")

# Expression output
client.maestro.add_output("maxOut", "TRAN2", output_type="point", expr='ymax(VT("/OUT"))')

# Spec: maxOut < 400mV
client.maestro.set_spec("maxOut", "TRAN2", lt="400m")

# Spec: BW > 1GHz
client.maestro.set_spec("BW", "AC", gt="1G")
```

## 写入设置：变量

| Python | SKILL | 说明 |
|--------|-------|-------------|
| `client.maestro.set_var(name, value, *, type_name="", type_value="", session="")` | `maeSetVar` | 设置全局变量或 corner 扫描 |
| `client.maestro.get_var(name, *, session="")` | `maeGetVar` | 获取变量值 |

```python
client.maestro.set_var("vdd", "1.35")
client.maestro.get_var("vdd")  # => '"1.35"'

# 测试级变量（ADE Explorer 单测试防 EXPLORER-1610 弹窗）
client.maestro.set_var("vdd", "1.8", type_name="test", type_value="MY_TEST", session=session)

# Corner sweep
client.maestro.set_var("vdd", "1.2 1.4", type_name="corner", type_value='("myCorner")')
```

> **变量作用域避坑（`EXPLORER-1610`）**：在 ADE Explorer 单测试场景下，只设全局变量 `set_var("vdd", "1.8")` 时，点运行可能弹 `EXPLORER-1610: variables were found which are not set` 模态框并导致网表漏掉 `parameters vdd=...`。若存在明确测试名，请同步写入测试级变量（`type_name="test", type_value=test_name`）。

## 写入设置：参数（参数扫描）

| Python | SKILL | 说明 |
|--------|-------|-------------|
| `client.maestro.get_parameter(name, *, type_name="", type_value="", session="")` | `maeGetParameter` | 读取参数值 |
| `client.maestro.set_parameter(name, value, *, type_name="", type_value="", session="")` | `maeSetParameter` | 添加或更新参数 |

```python
client.maestro.set_parameter("cload", "1p")
client.maestro.set_parameter("cload", "1p 2p", type_name="corner", type_value='("myCorner")')
```

## 写入设置：环境与仿真器选项

| Python | SKILL | 说明 |
|--------|-------|-------------|
| `client.maestro.set_env_option(test, options, *, session="")` | `maeSetEnvOption` | 设置模型文件、视图列表等 |
| `client.maestro.set_sim_option(test, options, *, session="")` | `maeSetSimOption` | 设置 reltol、temp、gmin 等选项 |

```python
# Change model file section
client.maestro.set_env_option("TRAN2",
    '(("modelFiles" (("/path/model.scs" "ff"))))')

# Change temperature
client.maestro.set_sim_option("TRAN2", '(("temp" "85"))')
```

## 写入设置：Corner

| Python | SKILL | 说明 |
|--------|-------|-------------|
| `client.maestro.set_corner(name, *, disable_tests="", session="")` | `maeSetCorner` | 创建或修改空的 corner |
| `client.maestro.setup_corner(name, *, model_file="", model_section="", variables={}, session="")` | `maeSetCorner` + `maeSetVar` + `axl*` | **推荐。** 创建完整的 corner，配置模型文件、模型段和变量，无需编辑 XML |
| `client.maestro.load_corners(filepath, *, sections="corners", operation="overwrite")` | `maeLoadCorners` | 从 CSV 加载 corner |

```python
# Create a fully configured corner (recommended)
client.maestro.setup_corner("tt_25",
             model_file="/path/to/mypdk.scs",
             model_section="tt",
             variables={"temperature": "25", "vdd": "1.2"},
             session=session)

# Create empty corner only
client.maestro.set_corner("myCorner", disable_tests='("AC" "TRAN")')

# Load corners from CSV
client.maestro.load_corners("my_corners.csv")
```

> **模型段命名避坑（`EXPLORER-2310`）**：部分 PDK（如 SMIC18 `ms018_rf_v1p9_spe.lib`）包含以**数字开头**的特殊模型段（如 `3tdiffind_tt`）。直接将其作为裸字符串写入 Maestro Corner 会被 ADE 当成非法数值表达式报错，并弹出 `EXPLORER-2310` 模态框锁死 CIW！配置 Corner 时请**只切换本电路实际用到的器件模型段**（如 `tt/ff/ss`、`bjt_*`、`res_*`、`mim_*`、`var_*`），跳过不相关或数字开头的电感/特殊段。

## 写入设置：运行模式与作业控制

| Python | SKILL | 说明 |
|--------|-------|-------------|
| `client.maestro.set_current_run_mode(run_mode, *, session="")` | `maeSetCurrentRunMode` | 切换运行模式 |
| `client.maestro.set_job_control_mode(mode, *, session="")` | `maeSetJobControlMode` | 设置作业控制模式，IC26.1 使用 LSCS 或 ICRP |
| `client.maestro.set_job_policy(policy, *, test_name="", job_type="", session="")` | `maeSetJobPolicy` | 传入作业策略属性列表（DPL），按目标会话、测试和作业类型应用 |

```python
client.maestro.set_current_run_mode("Single Run, Sweeps and Corners", session=session)
```

运行模式决定跑哪些点。作业控制模式决定由哪种 Cadence 机制管理作业。实际在本机还是集群运行取决于生效的 Job Policy。不要把 `Local` 或 `LSF` 传给 `maeSetJobControlMode`。

先绑定具体实例和会话，按实际 IC 版本查对应的 SKILL Reference。检查全局及各 Test 的生效策略，尤其是 simulation 和 netlisting 的独立设置。IC26.1 可用 `maeGetJobPolicyByName` 按名获取 DPL，不能把策略名或文件路径直接作为 DPL。站点已注册的策略未必被当前测试使用。本次仿真的临时策略交给 `maestro_run` 规划、回读与恢复，不手工改共享策略文件。

> 另请参阅：[maestro-run-and-export.md](maestro-run-and-export.md)（运行仿真、异步作业、导出、ADE 迁移与保存）。

### 只读集群预检

用户只想评估集群时调用 `sim_environment`，用 `action="preflight"`、`engine="maestro"`，传入目标 `spectre` 版本、`queue`、单作业 `threads` 和并行 `jobs`。仅在用户指定已有实例后使用 `instance_id` 和 Editing `session`。如需限定 IC 版本，另传 `ic`、`isr`。未绑定时只做预估，不为此启动 Virtuoso。缺少证据时说明原因，不更改策略或投递。查手册用实际连接返回的 IC 安装标签和安装根做严格查询，禁止把 build 后缀当 ISR。
