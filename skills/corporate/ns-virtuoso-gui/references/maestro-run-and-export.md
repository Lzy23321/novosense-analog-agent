# Maestro 运行仿真、异步作业、导出与迁移（Python API）

## 运行仿真
| Python | SKILL | 说明 |
|--------|-------|-------------|
| `client.maestro.run_simulation(*, session="", callback="", timeout=None)` | `maeRunSimulation` | 异步启动仿真，返回历史记录名；`timeout` 限制等待运行请求获受理的时间 |
| `client.maestro.run_and_wait(*, session="", timeout=600)` | `maeRunSimulation(?callback ...)` + 本机完成标记轮询 | **推荐。** 启动并等待仿真，不阻塞 SKILL 通道；`timeout` 是覆盖请求受理和完成状态轮询的端到端总时限 |

```python
# Recommended: run_and_wait (no race condition, SKILL stays free)
history, status = client.maestro.run_and_wait(session=session, timeout=600)

# Or manual two-step (if you need custom callback):
# history = client.maestro.run_simulation(session=session)
# ... SKILL channel is free, do other work ...
```

### 可跨进程跟踪的异步作业

如果仿真需要在提交它的 Python 进程退出后继续运行，请使用 `MaestroJobManager`。它会注册 Cadence 完成回调，只发送一次 `maeRunSimulation`，并在本地按 `run_id` 保存作业清单。后续调用 `status()` 和 `log()` 时，只读取 Virtuoso GUI 主机上的小文件，无需发送 SKILL，也无需原来的 `VirtuosoClient` 对象。

```python
from pathlib import Path
from virtuoso_bridge import VirtuosoClient
from virtuoso_bridge.virtuoso.maestro import MaestroJobManager

root = Path("results/maestro-jobs")
client = VirtuosoClient.from_env()
jobs = MaestroJobManager.from_client(client, local_root=root, local_gui=True)
job = jobs.submit(session=session, run_id="long-tran-001")
client.close()

# A later Python process can reattach without contacting the CIW.
with MaestroJobManager.local(local_root=root) as jobs:
    job = jobs.load("long-tran-001")
    status = jobs.status(job)
    print(status.state, status.history)
```

如果已确认 Virtuoso GUI 确实在本机运行，请显式授权使用本地文件系统传输。仅凭 TCP 端点是回环地址，无法证明 GUI 位于本机：

```python
jobs = MaestroJobManager.from_client(
    client,
    local_gui=True,
    local_root=root,
)
```

后续可用 `MaestroJobManager.local()` 查询已保存句柄对应的作业。

提交作业时必须指定处于 Editing 模式的具体 Maestro GUI 会话。提交操作会启用共享 CIW 对话框保护，并支持恢复正在处理的请求。启动确认丢失时，`MaestroJobSubmissionError.state` 为 `unknown`，异常中会保留生成的 `run_id`，启动请求不会重复发送。如果系统已经签发经过身份验证的请求句柄，作业清单也会保留它。恢复回执时请复用已通过身份验证的客户端。如果在另一个进程中操作，请按[共享 CIW 恢复说明](shared-ciw-dialogs.md)，使用原先可访问的端点和妥善保管的凭据重建专用于回执的客户端。普通的 `from_env()` 工厂方法可能会发出 SKILL 身份探测请求，不能用来恢复已阻塞的 CIW。已有专用于回执的 `client` 后，按以下方式核实状态，无需再次提交仿真：

```python
with MaestroJobManager.local(local_root=root) as jobs:
    job = jobs.load("long-tran-001")
    if job.request_handle is not None:
        job = jobs.reconcile(job, client=client)
```

回执能否恢复，取决于守护进程的保留期限和身份是否一致。若回执已过期、守护进程已重启、端点已更改或结果无法验证，状态仍为 `unknown`，切勿据此再次调用 `maeRunSimulation`。系统也会保留提交前检查会话状态、设置回调等请求的回执。核实时只记录这些请求原来的结果，不会接着提交仿真，也不会将 `t` 当作仿真历史记录。此类前置请求的结果确认后，由于仿真从未启动，作业状态为 `failed`。启动新作业是另一项独立操作。

可持久保存的句柄绑定了配置中指定和实际观测到的 GUI 主机、运行账号、作业命名空间、Virtuoso PID 以及进程启动标识。`status()`、`log()` 和 `reconcile()` 在读取本地作业文件前，会检查主机、账号或命名空间是否发生变化，发现不一致即拒绝操作。配置名称只是标签，不能用于确认传输端点的身份。默认拒绝开发阶段使用的 schema-1 清单；只有显式调用 `load(run_id, migrate_legacy=True)` 才会将其绑定到当前所选端点。若缺少原始进程的启动信息，迁移后的句柄不会根据 PID 是否存活来判断作业状态。

`status().state` 的取值为 `running`、`completed`、`failed`、`missing` 或 `unknown`。它们反映观察当时的状态，未必单向变化。回调标记变得可见后，`unknown` 或 `missing` 也可能变为 `completed`。`completed` 只说明 Cadence 回调已执行；仿真器是否成功、输出是否满足指标以及设计是否通过验收，都需另行核实。

生命周期日志只记录提交和完成事件。请另行查看 Maestro 历史记录和仿真器输出，以验证结果。

## 导出

| Python | SKILL | 说明 |
|--------|-------|-------------|
| `client.maestro.create_netlist_for_corner(test, corner, output_dir, *, session="")` | `maeCreateNetlistForCorner` | 导出一个 corner 的网表，可显式指定源会话 |
| `client.maestro.export_output_view(filepath, *, view="Detail")` | `maeExportOutputView` | 将结果导出为 CSV |
| `client.maestro.write_script(filepath)` | `maeWriteScript` | 将设置导出为 SKILL 脚本 |

```python
client.maestro.create_netlist_for_corner(
    "TRAN2",
    "myCorner_2",
    "./myNetlistDir",
    session=session,
)
client.maestro.export_output_view("./results.csv")
client.maestro.write_script("mySetupScript.il")
```

## 迁移

| Python | SKILL | 说明 |
|--------|-------|-------------|
| `client.maestro.migrate_adel_to_maestro(lib, cell, state)` | `maeMigrateADELStateToMaestro` | ADE L → Maestro |
| `client.maestro.migrate_adexl_to_maestro(lib, cell, view="adexl", *, maestro_view="maestro")` | `maeMigrateADEXLToMaestro` | ADE XL → Maestro |

```python
client.maestro.migrate_adel_to_maestro("myLib", "myCell", "spectre_state1")
client.maestro.migrate_adexl_to_maestro("myLib", "myCell")
```

## 保存

| Python | SKILL | 说明 |
|--------|-------|-------------|
| `client.maestro.save_setup(lib, cell, *, session="")` | `maeSaveSetup` | 将 maestro 设置保存到磁盘 |

```python
client.maestro.save_setup("myLib", "myCell", session=session)
```
