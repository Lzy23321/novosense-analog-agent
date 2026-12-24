# Maestro 快照、结果读取与波形导出（Python API）

## 读取配置：统一入口 `snapshot()`

`maestro/reader/snapshot.py`

本库以**原始 SKILL 输出为准**，Python 端不做 alist → dict 转换。``snapshot()`` 原样返回带标签的 SKILL 探测输出。使用方（AI 或脚本）像阅读 XML 或 `.log` 文本一样，直接读取 SKILL alist。

```python
d = client.maestro.snapshot()
# d = {
#   "session": "fnxSessionN",       # davSession of focused window
#   "app": "assembler",
#   "lib": "...", "cell": "...", "view": "maestro",
#   "mode": "Editing", "unsaved": False,
#   "raw_sections": [
#     ('ddGetObj("LIB")~>readPath',                          '"/path/to/project/LIB"'),
#     ('maeGetSetup(?session "fnxSession18")',               '("TB_OTA")'),
#     ('maeGetEnabledAnalysis("TB_OTA" ?session ...)',       '("ac" "dc" "noise")'),
#     ('maeGetAnalysis("TB_OTA" "ac" ?session ...)',         '(("anaName" "ac") ...)'),
#     ...
#   ],
# }
```

``raw_sections`` 中的每个元组都是**（实际执行的 SKILL 字符串，原始输出）**。标签就是 SKILL 语句本身，没有另外的“函数名”或“说明”。

`client.maestro.snapshot()` 始终读取**当前获得焦点**的 GUI maestro 窗口（``hiGetCurrentWindow()``，不接收 `session` 参数）。先按[会话流程](simulation-flow.md)核实目标窗口和焦点，校对返回的库、单元与视图（注意：后台无窗口的 `open_session()` 不会产生焦点窗口，无法直接用 `snapshot()` 读取）。

### 将快照写入磁盘：`client.maestro.snapshot(output_root="...")`

除了返回相同内容的字典，还会把完整快照写入磁盘。目录结构如下：

```
{output_root}/{YYYYMMDD_HHMMSS}__{lib}__{cell}/
├── maestro.sdb                    raw Cadence sdb
├── state_from_sdb.xml             YAML-filtered subset
├── active.state                   raw per-test state
├── state_from_active_state.xml    YAML-filtered + stale-test "tombstone" removal
├── state_from_skill.txt           ~16 raw SKILL probe outputs in [label] value format
└── {history_name}/                newest run
    ├── {history_name}.log         OA library log
    └── {point_subdir}/.../netlist/
        {netlist,input.scs,qpInformation.ils,exprOutputs.json,paramInfo.ils}
        + psf/spectre.out + psf/logFile
                                    per-point (all corners), packed via tar
```

返回的字典会增加 ``output_dir`` 字段，其值为快照目录路径。

XML 过滤器按 ``src/virtuoso_bridge/virtuoso/maestro/snapshot_filter.yaml`` 中的清单保留内容。修改该文件即可调整要保留的 `<active>` 子元素或 `<Test>` 组成项。

## XML 过滤纯函数

`maestro/reader/_parse_sdb.py`

| Python | 输入 | 输出 |
|--------|-------|--------|
| `filter_sdb_xml(xml_text) → str` | `maestro.sdb` 原始文本 | 按 YAML 清单过滤后的 XML（保留关键信息） |
| `filter_active_state_xml(xml_text, *, valid_test_names=None) → str` | `active.state` 原始文本 | 按 YAML 清单过滤后的 XML；`valid_test_names` 会剔除残留的 `<Test>` 块，这些测试已不在 sdb 的 `<active><tests>` 中 |

两者都是纯函数，不执行 I/O，也不需要客户端。若已通过其他方式将 XML 保存到磁盘，可直接用它们处理。

## 仿真后读取结果

`maestro/reader/runs.py`

### read_results：按仿真点和输出项读取结果

内部调用 `maeExportOutputView ?view "Detail"` 将完整的 Cadence 结果表导出为 CSV，在本机按仿真点解析。由此得到的是*所有仿真点 × 所有输出项*的结果。相比之下，`maeGetOutputValue` 只读取当前选中的点，`.log` 摘要也只给出“最佳”点。

```python
results = client.maestro.read_results(session, lib="myLib", cell="myTB", history=history)
# {
#   "history": "Interactive.7",
#   "tests":   ["TB_OTA"],
#   "points":  [
#     {"point": 1,
#      "parameters": {"VDD": "0.9", "CONFIG/...": "calibre"},
#      "outputs":    {"Gain_dB": {"value": "21.63",
#                                  "spec": "", "weight": "",
#                                  "pass_fail": ""},
#                     ...}},
#     {"point": 2, ...},
#   ],
#   "outputs":       [...],   # back-compat flat list across points
#   "overall_spec":  "passed" | "failed" | None,
#   "overall_yield": "(nil Yield 100 PassedPoints 3 ...)" | None,
# }
```

此操作要求 GUI 模式（`maeOpenResults`）。`history` 取本次 `sim_job` 核实的确切 History。省略时 SDK 会自动查找最新有效记录，可能读到另一轮，不能据此验收。传入 `include_raw=True` 可将导出的原始 CSV 附在 `"raw_csv"` 字段中。

### export_waveform：通过 OCEAN 导出波形

```python
client.maestro.export_waveform(session,
    'dB20(mag(VF("/VOUT") / VF("/VSIN")))',
    "output/gain_db.txt",
    analysis="ac",
    history="Interactive.7",
    precision=12,
    width=20,
    number_notation="none",
)

client.maestro.export_waveform(session,
    'getData("out" ?result "noise")',
    "output/noise.txt", analysis="noise", history=history)
```

依次调用 `maeOpenResults` → `selectResults` → `ocnPrint`，读取本次生成的本地文本文件，并清理此次操作的唯一临时文件。使用本次已确认的历史记录名，通过 `history=` 显式传入，以免导出时误用更新一轮的结果。

发送任何 SKILL 语句之前，接口都会校验以下格式参数：

- `precision` 必须为 1–16 位有效数字。
- `width` 至少为 4 个字符。若要完整显示指定的所有有效数字，请将它设为不小于 `precision` 的值。
- `number_notation` 接受 `"suffix"`、`"engineering"`、`"scientific"` 或 `"none"`。默认值为 `"scientific"`。`"none"` 跳过逐值格式化，导出大量数据时会快得多。

### open_waveform_viewer：在 ViVA/AWV 中交互查看波形

为指定 Maestro 历史记录中的指定信号打开交互式波形窗口。波形窗口打开期间，该辅助函数会保持对应的 Maestro 结果会话处于活动状态。查看完毕，将返回的窗口句柄和会话句柄传给 `client.maestro.close_waveform_viewer()`。

```python
result = client.maestro.open_waveform_viewer(
    "myLib", "myTB", "Interactive.7", signals=["/OUT", "/IN"],
    result="tran",
)
# result.output encodes the retained Maestro session and waveform window.

client.maestro.close_waveform_viewer(window=12, session="fnxSession7")
```

仅在确知原始 PSF 目录时使用 `results_dir=`。在该模式下，`openResults()` 失败会报错，不会改用其他活动结果上下文。
