# Maestro 配置写入（Test / 分析 / 变量 / Corner，Python API）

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

```python
# Enable transient with stop=60n
client.maestro.set_analysis("TRAN2", "tran", options='(("stop" "60n") ("errpreset" "conservative"))')

# Enable AC
client.maestro.set_analysis("TRAN2", "ac", options='(("start" "1") ("stop" "10G") ("dec" "20"))')

# Disable tran
client.maestro.set_analysis("TRAN2", "tran", enable=False)
```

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

# Corner sweep
client.maestro.set_var("vdd", "1.2 1.4", type_name="corner", type_value='("myCorner")')
```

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

## 写入设置：运行模式与作业控制

| Python | SKILL | 说明 |
|--------|-------|-------------|
| `client.maestro.set_current_run_mode(run_mode, *, session="")` | `maeSetCurrentRunMode` | 切换运行模式 |
| `client.maestro.set_job_control_mode(mode, *, session="")` | `maeSetJobControlMode` | 设置 Local、LSF 等作业控制模式 |
| `client.maestro.set_job_policy(policy, *, test_name="", job_type="", session="")` | `maeSetJobPolicy` | 设置作业策略 |

```python
client.maestro.set_current_run_mode("Single Run, Sweeps and Corners")
client.maestro.set_job_control_mode("Local")
```

> 另请参阅：[maestro-run-and-export.md](maestro-run-and-export.md)（运行仿真、异步作业、导出、ADE 迁移与保存）。
