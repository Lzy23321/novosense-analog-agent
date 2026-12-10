# Maestro 底层 SKILL：阻塞坑点、Pnoise 限制与 OCEAN 速查

## 已知阻塞问题

- **GUI 对话框**可能阻塞 SKILL 执行通道。常见弹窗包括 “Specify history name”、“No analyses enabled” 和 “Change Mode Confirmation”。可通过 本机 X11 检查选定 PID 对应的进程；切勿在共享 CIW 中自动关闭当前表单。参见[共享 CIW 对话框保护](shared-ciw-dialogs.md)。
- 仿真前**必须检查并保存原理图**（`schCheck` + `dbSave`），否则生成网表会失败并弹出对话框。
- **应在 GUI 中打开原理图**，以便 Maestro 正确引用。
- **`maeOpenSetup` 会创建后台编辑锁**。应等到仿真或请求结果明确后，再关闭本流程打开的后台会话。超时后不要自动强制关闭会话或删除锁。

<a id="pnoise-jitter-event--automation-limitation"></a>

## Pnoise 抖动事件的自动化限制

pnoise 的 “jitter event” 表（Choosing Analyses → pnoise 中的 Add/Delete 按钮）**无法单靠 SKILL API 完全自动化操作**。Add 按钮对应的内部函数 `_spectreRFAddJitterEvent` 确实存在，但它依赖 Qt 控件的状态，而 `asiSetAnalysisFieldVal` 无法设置这个状态。

### 可行的操作

可按如下方式设置 pnoise 分析参数（频率范围、方法和触发节点）：
```python
client.execute_skill(f'maeSetAnalysis("{test}" "pnoise" ?enable t ?options `(...) ?session "{session}")')
```

**注意：** `maeGetAnalysis` 和 `maeSetAnalysis` 无需配合 `hiSetCurrentWindow` 使用，两者直接操作当前活动的 maestro 会话。`?options` 参数既支持反引号语法 `` `(("key" "val")) ``，也支持 `list(list("key" "val"))`。

可以在内存中设置 `measTableData` 字段，但在已观察到的变通做法中，必须在 pnoise 分析表单上单击 Apply 才能保存。这项实验依赖 GUI，不能当作共享 CIW 的恢复步骤。请让用户在已明确辨认的表单上单击 Apply。直接调用 `hiFormApply(hiGetCurrentForm())` / `hiFormDone(hiGetCurrentForm())` 可能误操作其他表单。实际采用前，应核对所安装的 Cadence 版本，并回读已持久化的数据。

### 无效的做法

- `_spectreRFAddJitterEvent(asiGetCurrentAnalysisForm() 'pnoise "")`：函数存在，但读不到通过 `->value =` 设置的表单字段值（Qt 控件未同步）。
- 只用 `asiSetAnalysisFieldVal` 设置 `measTableData` 而不在表单上单击 Apply：数据只留在内存中，不会写入 sdb。

### 目前最可行的变通方法

从参考 maestro 复制 `active.state`，再替换实例路径：
```python
# active.state is XML — jitter events stored here, not in maestro.sdb
from pathlib import Path

source = Path(src_maestro) / "active.state"
target = Path(dst_maestro) / "active.state"
target.write_bytes(source.read_bytes().replace(b"/I4/", b"/X_DUT/"))
```
然后关闭并重新打开 maestro，使其从 `active.state` 加载数据。

### 已尝试但未能解决问题的方法

| 方法 | 结果 |
|----------|--------|
| `_spectreRFAddJitterEvent` | 函数存在，但返回 nil，表格仍为空 |
| 单独调用 `asiSetAnalysisFieldVal("measTableData" ...)` | 内存已更新，但未持久化 |
| `asiSetAnalysisFieldVal` + `hiFormApply` | 已写入 sdb，但 GUI 表格可能仍不显示 |
| 调用 `maeSetAnalysis` 并传入 measTableData 选项 | 内存已更新，但未持久化 |
| 设置表单字段 `->value =` 后调用 `_spectreRFAddJitterEvent` | Qt 控件未同步 SKILL 端设置的值 |
| `_spectreRFDeleteJitterEvent` | **有效**，可以删除已有事件 |

### 关键文件

- `maestro/active.state`：保存抖动事件数据的 XML 文件（该数据不在 `maestro.sdb` 中）。
- `maestro/maestro.sdb`：保存 maestro 设置的 XML 文件，包括测试、分析、输出和变量。
- 两者都是文本格式的 XML，均可用 `sed` 编辑。

<a id="reading-results--ocean-api"></a>

## 通过 OCEAN API 读取结果

所有 OCEAN 函数都内置于 CIW，无需另行加载。

```python
results_dir = client.execute_skill(
    'asiGetResultsDir(asiGetCurrentSession())'
).output.strip('"')
client.execute_skill(f'openResults("{results_dir}")')
client.execute_skill('selectResults("ac")')
client.execute_skill('outputs()')
client.execute_skill('sweepNames()')

# Export waveform to text
client.execute_skill(
    'ocnPrint(dB20(mag(v("/OUT"))) ?numberNotation (quote scientific) '
    '?numSpaces 1 ?output "/tmp/ac_db.txt")'
)
client.download_file('/tmp/ac_db.txt', Path('output/ac_db.txt'))
```

<a id="ocean-quick-reference"></a>

## OCEAN 速查表

| 函数 | 用途 |
|----------|---------|
| `openResults(dir)` | 打开 PSF 结果目录 |
| `selectResults(analysis)` | 选择分析类型 |
| `outputs()` | 列出可用的信号名 |
| `sweepNames()` | 列出扫描变量名 |
| `v(signal)` | 获取电压波形对象 |
| `ocnPrint(wave ?output path)` | 将波形导出到文本文件 |
| `value(wave time)` | 获取指定时刻的值 |

<a id="complete-maestro-workflow-python"></a>

## 完整的 Maestro 工作流程（Python）

本例管理专用 CIW 的整个会话生命周期。若 Maestro 为共享会话或已由用户打开，请按 [simulation-flow.md](simulation-flow.md) 中的步骤，明确指定会话并启用保护。

```python
client = VirtuosoClient.from_env()

# 1. Open Maestro in GUI mode (required for supported simulation flows)
session = client.maestro.open_gui_session(lib, cell)

# 2. Create/configure the test with the high-level wrappers
client.maestro.create_test(
    "AC", lib=lib, cell=cell, view="schematic", session=session)
client.maestro.set_analysis("AC", "tran", enable=False, session=session)
client.maestro.set_analysis(
    "AC", "ac",
    options='(("start" "1") ("stop" "10G") ("dec" "20"))',
    session=session,
)
client.maestro.add_output(
    "Vout", "AC", output_type="net", signal_name="/OUT", session=session)
client.maestro.set_var("c_val", "1p,100f", session=session)
client.maestro.save_setup(lib=lib, cell=cell, session=session)

# 3. Recommended: callback + marker polling keeps the SKILL channel free.
# timeout is one end-to-end budget for request acceptance and completion.
history, status = client.maestro.run_and_wait(
    session=session, timeout=300)
history = history.strip('"')

# 4. Consume exactly the run that just completed.
results = client.maestro.read_results(
    session, lib=lib, cell=cell, history=history)
# Close only after verifying a completed run and an authorized lifecycle end:
# client.maestro.close_gui_session(session, save=False)
```

旧的底层流程可能会先调用 `maeRunSimulation()`，再调用 `maeWaitUntilDone('All)`，这会阻塞 SKILL 通道，无法再通过 SKILL 检查状态。独立的 本机 X11 检查通道仍可使用。仅在手动诊断时保留该做法；新的自动化流程请使用 `run_and_wait()`。

<a id="examples"></a>

## 示例

- `examples/01_virtuoso/maestro/01_read_focused_maestro.py` — 在内存中为当前获得焦点的 maestro 创建快照
- `examples/01_virtuoso/maestro/02_snapshot_with_metrics.py` — 将当前获得焦点的 maestro 快照写入以时间戳命名的目录
- `examples/01_virtuoso/maestro/03_bg_open_read_close_maestro.py` — 在后台打开会话 → 读取配置 → 关闭会话
- `examples/01_virtuoso/maestro/04_gui_open_snapshot_close.py` — 打开 GUI → 生成快照 → 关闭会话（完整生命周期）
- `examples/01_virtuoso/maestro/05_gui_session_lifecycle.py` — GUI 会话生命周期的集成测试
- `examples/01_virtuoso/maestro/06a_rc_create.py` — 创建 RC 原理图和 Maestro 设置（单元名自动带时间戳）
- `examples/01_virtuoso/maestro/06b_rc_simulate_and_read.py` — 在 GUI 模式下运行仿真、读取结果并导出波形

## axl* API：变量管理

`axl*` 函数直接操作 Maestro 设置数据库，可用来删除 `maeDeleteVar` 无法处理的测试级变量。

```scheme
; Get the setup database handle
axlGetMainSetupDB("fnxSession1")         ; => 7918 (integer handle)

; Get a test handle
axlGetTest(axlGetMainSetupDB("fnxSession1") "IB_PSS")   ; => 7936

; Get a variable element from a test
axlGetVar(axlGetTest(axlGetMainSetupDB("fnxSession1") "IB_PSS") "f")  ; => 7958

; Delete a test-level variable
axlRemoveElement(axlGetVar(axlGetTest(axlGetMainSetupDB("fnxSession1") "IB_PSS") "f"))
; => t

; Delete a global variable
axlRemoveElement(axlGetVar(axlGetMainSetupDB("fnxSession1") "f"))
```

**注意：** 如果某个全局变量在测试中有局部副本，必须先删除所有测试中的这些副本，再删除全局变量。逐个测试使用 `axlGetTest` + `axlGetVar` + `axlRemoveElement`，最后再删除全局变量。

## 另请参阅

- `maestro-python-api.md` — Python API 参考（会话管理、读取和写入）
