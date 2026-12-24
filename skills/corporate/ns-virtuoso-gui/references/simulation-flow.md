# 标准仿真流程（GUI 模式）

常规电路独立仿真优先走 `ns-spectre-run`（`spectre_run` + `pdk_netlist_gen`），零 GUI License，支持并行。仅当用户明确要求通过 ADE Maestro 跑仿真、复现 Maestro Corner/MC 或读取既有 Maestro 历史时，使用本册。

## 一次运行的顺序

1. **确定实例。** 默认通过 `virtuoso_ensure_session` 使用独占的后台 Xvfb。仅用户明确要求使用桌面时才用 `virtuoso_check_connection` 连接已选 GUI。对已有运行只查原 `run_id`，不要为恢复任务新开实例。
2. **定位窗口。** 用 `list_session_states()` 和 `get_session_state(session)` 核对实例、具体会话、窗口、库、单元、视图与 Editing 权限。不能选列表首项。专用实例尚未打开目标窗口且确认无其他会话受影响时，才用 `client.maestro.open_gui_session(lib, cell)`。该辅助函数可能清理其他窗口，禁止用来接入用户已打开的会话。Xvfb 内仍需 GUI 窗口，`open_session` 创建的无窗口会话不适用。
3. **核实范围。** 确认当前焦点对应目标后读 `snapshot()`，核对全部已启用 Test、分析、Corner、变量、输出和 MC 配置。修改设计或保存设置需要单独授权。共享 CIW 中对话框未解决时按[对话框保护](shared-ciw-dialogs.md)处理。
4. **提交与跟踪。** 按[运行参数和确认规则](maestro-run-and-export.md)调用 `maestro_run`。等待确认时仅呈现本次差异。提交后用 `sim_job` 跟踪，回执不明保留原编号，禁止直接通过 Bridge、SKILL 或调度器再投。不要自动保存、关窗或重启进程。
5. **验收。** 用 `sim_job` 的 `result` 查看执行与指标证据。只有取得本次确切 History 后才读结果，勿选“最新”。下面的 `history` 来自核对过的这次任务。输出量大时先按需汇总。

```python
results = client.maestro.read_results(session, lib=lib, cell=cell, history=history)
for point in results.get("points", []):
    print(point["point"], point.get("parameters", {}))
    for name, output in point.get("outputs", {}).items():
        print(name, output.get("value"), output.get("pass_fail"))
```

## 检测 Maestro 会话状态

不同版本的只读检查接口有差异。单个 SKILL 调用返回 `nil` 不能证明会话可编辑或没有未保存的改动。

使用结构化探测接口。它先以原子操作确定窗口与会话的对应关系，再解析能识别的**窗口标题**格式：

```python
state = client.maestro.get_session_state(session)
if state.access == "unknown" or state.unsaved is None:
    raise RuntimeError("Maestro state is not safe for a lifecycle mutation")
```

| 标题格式 | 状态 |
|---------------|-------|
| `...Assembler Editing: LIB CELL maestro` | 可编辑，无未保存的更改 |
| `...Assembler Editing: LIB CELL maestro*` | 可编辑，**有未保存的更改**（末尾带 `*`） |
| `...Assembler Reading: LIB CELL maestro` | 只读 |

标题解析会受版本和语言环境影响。无法识别的标题一律记为 `unknown`，不能据此认定会话只读或所有更改都已保存。调用 `maeMakeEditable()` 或关闭窗口之前，请先检查该状态，以免操作错误的会话，或触发 ASSEMBLER-8127 错误或模态对话框。

## 关闭 Maestro 会话

以下示例仅适用于已核实由本流程管理的会话，并且没有待处理或结果不明的请求或仿真。强制关闭会话可能会取消仿真。

### 通过 GUI 打开的会话（`maeCloseSession` 对此无效）

通过 Virtuoso GUI（File → Open）打开的会话**无法用 `maeCloseSession` 关闭**，调用会返回 ASSEMBLER-8051。必须关闭 GUI 窗口：

```python
# Only after resolving unsaved changes and obtaining permission to close.
# Close by finding the window with matching session
client.execute_skill(f'''
foreach(w hiGetWindowList()
  when(car(errset(axlGetWindowSession(w))) == "{session}"
    hiCloseWindow(w)))
''')
```

### 后台会话（`maeOpenSetup`）

这类会话可以用 `maeCloseSession` 关闭：

```python
client.execute_skill(f'maeCloseSession(?session "{session}" ?forceClose t)')
```

### 清理范围

只关闭本流程管理的会话或窗口，并且要先确认其请求和仿真的结果。使用共享 CIW 时，请保持用户的会话打开。清除 cellview、删除锁文件或关闭所有会话都属于单独的维护操作。操作前必须确认没有正在运行的仿真占用相关资源，并取得覆盖全部影响范围的明确授权。

## 常见问题

| 问题 | 表现 | 处理方法 |
|---------|---------|-----|
| 残留的内部编辑锁 | ASSEMBLER-8127 | 核实持有锁的会话或仿真，只在授权范围内清理已确认失效的状态 |
| 无窗口会话 | 无法核实 Editing 窗口 | 仅在专用实例按需打开目标 GUI 会话 |
| 生效参数与预期不符 | Test 级覆盖或窗口选错 | 停止提交，核对实际会话及全局、Test 两级设置 |
| `maeCloseResults` 使 Maestro 处于只读状态 | 下次 `maeRunSimulation` 失败 | 先确认具体会话，再按授权更改访问模式，不要清理其他窗口 |
| 对 GUI 打开的会话调用 `maeCloseSession` | ASSEMBLER-8051: "opened from UI" | 改用 `close_gui_session` |
| 在多行 SKILL 中使用 `window:N` | `unbound variable - window` | 使用 `foreach(w hiGetWindowList() ...)` 根据 `w~>windowNum` 查找窗口 |

## 优化迭代

优先使用已有扫参或 Corner 配置。若确需逐轮调整，先核实上一轮的 History、执行结果和设置恢复情况。每轮只做已授权的修改并回读，分别记录参数、`run_id`、History 和指标。结果不明时暂停迭代，勿以重新运行代替对账。
