# Maestro Python API

本模块为 Cadence Maestro（ADE Assembler）的 SKILL 函数提供 Python 封装。

**包名：** `virtuoso_bridge.virtuoso.maestro`

```python
from virtuoso_bridge import VirtuosoClient
client = VirtuosoClient.from_registry(instance_id="<instance_id>")  # 沙盒读不到注册表时用 VirtuosoClient.local(port=port)
```

用 `client.maestro.*` 核实会话、配置和读取结果。运行统一用 `maestro_run`。`filter_sdb_xml`、`filter_active_state_xml` 和 `maestro_open_waveform_viewer_skill` 等纯辅助函数仍可独立调用。为兼容旧代码，仍保留 `function(client, ...)` 形式的入口。

## 两种会话模式

| | 后台（`open_session`） | GUI（`open_gui_session`） |
|---|---|---|
| 锁文件 | 创建 `.cdslck` | 创建 `.cdslck` |
| 读取配置 | 支持 | 支持 |
| 写入配置 | 支持 | 支持（需要 `maeMakeEditable`） |
| 运行仿真 | 可以启动，但 `close_session` 会取消仿真 | 支持 |
| `maestro_run` | 不支持，完成回调不可靠 | 需绑定具体 Editing 会话 |
| 关闭 | `close_session` → 移除锁 | `close_gui_session` |

**读写配置用后台会话，运行仿真用 GUI 会话。**

## 标准仿真流程

标准操作顺序（定位 Editing 会话 → 提交 → 按 History 读取结果）、常见问题以及优化迭代的写法，见 **[simulation-flow.md](simulation-flow.md)**。

## 会话管理

`maestro/lifecycle.py`

| Python | SKILL | 说明 |
|--------|-------|-------------|
| `client.maestro.open_session(lib, cell) -> str` | `maeOpenSetup` | 在后台打开，返回会话标识字符串 |
| `client.maestro.close_session(session)` | `maeCloseSession` | 关闭后台会话 |
| `client.maestro.find_open_session() -> str \| None` | `maeGetSessions` + `maeGetSetup` | 查找第一个包含有效测试的活动会话 |
| `client.maestro.open_gui_session(lib, cell, *, timeout=60) -> str` | `deOpenCellView(..., "a")` | 直接以可编辑模式打开 GUI（仿真必需） |
| `client.maestro.close_gui_session(session, save=True, *, timeout=60)` | `maeSaveSetup` + `hiCloseWindow`，必要时调用 `dbPurge` | 关闭 GUI 会话，检查失败时停止操作 |
| `client.maestro.purge_maestro_cellviews(*, timeout=60)` | `dbPurgeCellView` | 打开前清理残留的内部锁 |
| `client.maestro.get_session_state(session=None, *, timeout=30)` | 以原子操作获取窗口和会话清单 | 查询指定会话的确切状态或当前窗口的上下文 |
| `client.maestro.list_session_states(*, timeout=30)` | 以原子操作获取窗口和会话清单 | 列出所有探测到的 GUI 会话和无窗口会话 |
| `client.maestro.list_histories(session)` | `axlGetHistory` | 列出历史记录的确切名称、锁定状态及是否为当前记录 |
| `client.maestro.get_history(history, session=session)` | `axlGetHistoryEntry` | 按确切名称读取一条历史记录 |
| `client.maestro.set_history_lock(history, locked, session=session)` | `maeSetHistoryLock` | 显式设置锁定状态并校验 |
| `client.maestro.lock_history(history, session=session)` | `maeSetHistoryLock` | 锁定一条历史记录，可重复调用 |
| `client.maestro.unlock_history(history, session=session)` | `maeSetHistoryLock` | 解锁一条历史记录，可重复调用 |

```python
session = client.maestro.open_session("PLAYGROUND_AMP", "TB_AMP_5T_D2S_DC_AC")
# ... do work ...
client.maestro.close_session(session)
```

### 结构化会话状态

如果流程可能保存或丢弃更改、关闭 Maestro 窗口，或者将窗口切换为可编辑状态，请先使用状态 API：

```python
state = client.maestro.get_session_state(session)
print(state.context, state.access, state.unsaved)

for state in client.maestro.list_session_states():
    print(state.session, state.lib, state.cell, state.access)
```

`context` 的取值为 `gui`、`headless`、`no_window`、`non_maestro_window`、`not_found` 或 `unknown`。`access` 的取值为 `editing`、`reading` 或 `unknown`。`unsaved` 为 `None` 表示无法判断是否有未保存的更改，不能按已全部保存处理。返回对象还包含窗口和会话的确切标识、解析出的库/单元/视图、原始标题、判断依据的来源及诊断信息。

探测时先通过 `axlGetWindowSession` 和 `davSession` 建立窗口与会话的对应关系，再解析已知格式的 ADE 标题。未发现对应窗口的会话标记为 `headless`，探测接口无法据此断定它是特意打开的后台会话还是残留的 GUI 会话。探测数据格式错误或探测失败时，抛出 `MaestroStateProbeError`，不会返回空清单。

### 保留仿真历史记录

Maestro 通常只保留最近的若干条历史记录。锁定重要记录，可以避免其中的详细设置和仿真结果被自动删除：

```python
histories = client.maestro.list_histories(session)
for history in histories:
    print(history.name, history.locked, history.current)

result = client.maestro.lock_history("Interactive.7", session=session)
# Later, when retention is no longer required:
client.maestro.unlock_history("Interactive.7", session=session)
```

所有操作都必须明确指定会话和历史记录的确切名称。锁定和解锁均使用 `maeSetHistoryLock`，可重复执行，且会在更改后校验数据库状态。超时或连接中断后不会重试。如果一次回读无法确认已达到所要求的状态，则抛出 `MaestroHistoryOutcomeUnknown`。

### 蒙特卡洛配置与失配隔离

结构化蒙特卡洛 API 要求明确指定 Maestro 会话。它支持全局（工艺）变化、失配变化或二者叠加，也支持固定随机种子、采样设置、结果保留和按层次筛选 DUT：

```python
from virtuoso_bridge.virtuoso.maestro import (
    MonteCarloConfig,
    MonteCarloModule,
    MonteCarloModuleFilter,
)

config = MonteCarloConfig(
    variation="mismatch",
    points=200,
    seed=12345,
    save_mismatch=True,
    module_filter=MonteCarloModuleFilter(
        mode="include",
        modules=(
            MonteCarloModule(
                test="TRAN",
                instance="/I_CLK",
                master="myLib/clk_gen/schematic",
                kind="Master",
            ),
        ),
    ),
)

# Validate the exact target and show the planned SKILL without changing it.
plan = client.maestro.configure_monte_carlo(
    config, session=session, dry_run=True,
)

# Only when the configuration change has been authorized.
applied = client.maestro.configure_monte_carlo(config, session=session, save=False)
```

回读实际配置后，按[运行规则](maestro-run-and-export.md)用 `maestro_run` 提交一次。传 `expected_seed=12345`，按每个 Test 的实际 Corner 与样本数核实 `expected_points`，检查是否另含 Nominal。这两个参数不会改写 MC 配置。等待本次 History 确认并完成后才导出。导出目录用本人可持久访问的独立目录。

```python
client.maestro.export_monte_carlo_results(history, output_dir, session=session)
```

导出时传给 `axlWriteMonteCarloResultsCSV` 的参数是 `?outputPath`。IC6.1.8 随附的参考表误将此关键字写为 `?outputName`，而随附示例和实际可执行函数都要求使用 `?outputPath`。

`module_filter.mode="include"` 使失配仅作用于列出的 `dutSummary` 条目；`"exclude"` 则使失配作用于这些条目以外的所有模块。工艺变化始终作用于全局。比较 include/exclude 配置时应使用同一个随机种子，这样才能把结果的差异归因于所选模块。按组或用二分法排查，通常比逐个测试模块更快。

配置读写直接针对指定 `session` 的设置数据库。读取使用 `axlGetRunOptions`/`axlGetRunOptionValue`，写入使用 `axlPutRunOption`/`axlSetRunOptionValue`。即使设置中尚未生成 `donominal`、`dutsummary`、`ignoreflag` 等可选运行项，也可以用这种方式处理。读写不依赖当前获得焦点的 Maestro 窗口，也不依赖会话级的 `ocnxlMonteCarloOptions` 命令。

目标必须是一个可编辑的 Maestro GUI 会话，且事先没有未保存的设置更改。临时实验可设 `save=False`，关闭会话时不保存即可丢弃这些选项更改。超时或套接字连接中断后不会重试。配置写入返回 `MaestroMonteCarloOutcomeUnknown` 时先检查当前设置。仿真回执丢失时按原 `run_id` 对账，禁止重投。尚未配置蒙特卡洛运行选项时，`get_monte_carlo_config()` 返回 `None`，以区别于已配置为默认值的情况。

**`timeout` 关键字参数**（`open_gui_session` / `close_gui_session` / `purge_maestro_cellviews`）：分别限制辅助函数中每次阻塞式 SKILL 调用的等待时间。默认 60 秒，为冷启动打开 maestro 视图（繁忙服务器上的中位耗时为 15–30 秒）和关闭时的 `dbPurge` 留足时间。系统负载很高时可调大，例如 `timeout=120`。只有在自行实现了重试或取消逻辑时才应调小。

> 另请参阅：[maestro-snapshot-and-results.md](maestro-snapshot-and-results.md)（快照与读结果/ViVA）、[maestro-setup.md](maestro-setup.md)（写设置与 Corner）、[maestro-run-and-export.md](maestro-run-and-export.md)（运行、异步作业、导出与迁移）。
