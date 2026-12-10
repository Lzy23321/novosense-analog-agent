# 标准仿真流程（GUI 模式）

常规电路独立仿真优先走 `ns-spectre-run`（`spectre_run` + `pdk_netlist_gen`），零 GUI License，支持并行。仅当用户明确要求通过 ADE Maestro 跑仿真、复现 Maestro Corner/MC 或读取既有 Maestro 历史时，使用本册。

## 会话生命周期的管理范围

第一个示例假定使用专用 CIW，Maestro 会话的整个生命周期由本流程管理。`open_gui_session` 可能会清理其他会话或窗口，不能用它直接接入用户现有的会话。在共享 CIW 中，请使用兼容且已启用保护的客户端，按下文的步骤复用现有会话。无论哪种模式，若无法确定仿真或保存操作的结果，都不能据此关闭会话、重启守护进程或再次提交仿真。参见[共享 CIW 对话框保护](shared-ciw-dialogs.md)。

> **为什么使用 GUI 模式？** 后台会话（`open_session` / `maeOpenSetup`）可以读写配置，
> 但运行仿真时并不可靠。仿真完成回调可能不会触发，
> 而且 `close_session` 会取消正在进行的仿真。
> 本文支持的仿真流程要求使用 GUI 模式。

## 标准流程

```python
from virtuoso_bridge import VirtuosoClient

client = VirtuosoClient.from_env()
LIB, CELL = "myLib", "myTestbench"

# ── Step 1: Open the workflow's dedicated Maestro session ────────
# This helper can clean other sessions/windows. Use only in the authorized
# dedicated CIW; shared CIWs use an explicitly resolved existing session.
session = client.maestro.open_gui_session(LIB, CELL)

# ── Step 2: (Optional) Modify variables, outputs, etc. ──────────
# client.execute_skill(f'maeSetVar("CL" "1p" ?session "{session}")')

# ── Step 3: Save + run + wait ────────────────────────────────────
# save_setup persists changes; run_and_wait starts the simulation
# with a completion callback and polls the local completion marker.
# SKILL channel stays free during the wait.
client.maestro.save_setup(LIB, CELL, session=session)
history, status = client.maestro.run_and_wait(session=session, timeout=600)
history = history.strip('"')
print(f"Simulation {status}: {history}")

# ── Step 4: Read results ─────────────────────────────────────────
results = client.maestro.read_results(session, lib=LIB, cell=CELL, history=history)
for point in results.get("points", []):
    print(f"Point {point['point']}: {point.get('parameters', {})}")
    for name, info in point.get("outputs", {}).items():
        print(f"  {name}: {info.get('value', '')} {info.get('pass_fail', '')}")

# ── Step 5: (Optional) Export waveforms ──────────────────────────
# client.maestro.export_waveform(session, 'VT("/VOUT")', "output/vout.txt",
#                 analysis="tran", history=history)
```

## 已有打开的 GUI 会话时

复用已配置的客户端，根据选定的库、单元和窗口确定具体会话。不要用 `car(maeGetSessions())` 选择会话，排在第一位的可能属于其他设计。保存或更改用户的设置仍需获得授权。

使用已升级且兼容的守护进程时，对于已明确获准在共享 CIW 中运行的仿真，可在执行任何 SKILL 操作前主动启用保护：

```python
def run_existing_session(client, lib, cell, session):
    # session is the caller's verified library/cell/window binding.
    client.dialogs.enable_guard(protect_inflight=True)
    state = client.maestro.get_session_state(session)
    if (
        state.context != "gui"
        or state.access != "editing"
        or state.unsaved is None
        or state.session != session
        or (state.lib, state.cell, state.view) != (lib, cell, "maestro")
    ):
        raise RuntimeError("Resolve exact session state before saving/running")

    client.maestro.save_setup(lib, cell, session=session)
    history, status = client.maestro.run_and_wait(session=session, timeout=600)
    history = history.strip('"')
    results = client.maestro.read_results(
        session, lib=lib, cell=cell, history=history,
    )
    return history, status, results
```

保护检查失败或请求结果不明时，应停止流程。保留请求句柄，以及已确认的历史记录或标记文件，以便核实结果，切勿直接重试。缺少这些能力时，不要退回到无保护的旧版执行方式。新建普通客户端或重新加载守护进程都不能用来处理弹窗。

## `run_and_wait` 的工作原理

1. 定义 SKILL 回调过程，在仿真完成时写入标记文件。
2. 调用 `maeRunSimulation(?callback "proc_name")`。注册回调与启动仿真在同一步完成，不存在竞态。
3. 在本机文件系统轮询完成标记。轮询不占用 SKILL 通道。
4. 标记文件出现后返回 `(history, status)`。

`timeout` 是端到端总时限，涵盖 `maeRunSimulation` 请求受理和完成状态轮询。每次轮询的等待时间和轮询间的休眠时间都以剩余时间为上限。请求一经受理，等待期间 SKILL 通道即保持空闲，调用方可以读取配置，也可以通过独立的 X11 通道处理异常。

## 检测 Maestro 会话状态

目前**没有已知的直接 SKILL API** 可以查询 Maestro 会话是否只读、是否可编辑或是否有未保存的更改。在已验证的 IC6.1.8 环境中，之前为此测试的 `axl*` 和 `mae*` API（例如 `maeIsEditable`、`axlGetSetupMode`）均返回 `nil`。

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
# Save first if modified (check for trailing * in title)
client.execute_skill(f'maeSaveSetup(?lib "{LIB}" ?cell "{CELL}" ?view "maestro" ?session "{session}")')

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
| 使用 `open_session` 运行仿真 | `run_and_wait` 卡住或立即返回 | 改用 GUI 模式的 `open_gui_session`，不要用后台模式的 `open_session` |
| 跳过 `save_setup` | 仿真沿用旧参数 | 每次运行前都先保存设置 |
| `maeCloseResults` 使 Maestro 处于只读状态 | 下次 `maeRunSimulation` 失败 | 先确认具体会话，再按授权更改访问模式，不要清理其他窗口 |
| 对 GUI 打开的会话调用 `maeCloseSession` | ASSEMBLER-8051: "opened from UI" | 改用 `close_gui_session` |
| 在多行 SKILL 中使用 `window:N` | `unbound variable - window` | 使用 `foreach(w hiGetWindowList() ...)` 根据 `w~>windowNum` 查找窗口 |

## 优化迭代

如需扫描参数并反复运行仿真：

```python
for val in ["1p", "2p", "5p", "10p"]:
    client.execute_skill(f'maeSetVar("CL" "{val}" ?session "{session}")')
    client.maestro.save_setup(LIB, CELL, session=session)
    history, status = client.maestro.run_and_wait(session=session, timeout=600)
    history = history.strip('"')
    results = client.maestro.read_results(session, lib=LIB, cell=CELL, history=history)
    # ... process results ...
```

在共享 CIW 中，先升级守护进程，并在进入循环前调用 `client.dialogs.enable_guard(protect_inflight=True)`（单用 `enable_guard()` 只做事前检查）。保留用户的对话框，通过 本机 X11 检查，不要直接关闭当前表单。如果无法确认仿真是否已启动，请查询原请求的回执和完成标记。对于已受理的仿真，不要再次调用 `run_and_wait()` 来恢复。参见[共享 CIW 对话框保护](shared-ciw-dialogs.md)。仿真失败或结果不明时，必须先核实，再决定是否明确发起重试。
