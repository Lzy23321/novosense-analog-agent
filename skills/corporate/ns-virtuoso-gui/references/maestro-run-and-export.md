# Maestro 运行、跟踪与导出

## 1. 明确本次运行范围

先按[会话流程](simulation-flow.md)核对库、单元、视图、窗口和 Editing 状态。`maestro_run` 只接受已打开的具体会话，运行其中**全部已启用 Test**。若用户只要其中一个，先核对启用清单，范围不符则停止，另行确认调整。不要猜当前窗口、关闭其他会话、自动保存或临时改 Test 来凑范围。只读资源评估用[集群预检](maestro-setup.md)，不启动仿真。

## 2. 选择执行位置

1. 用户指定本机、集群、沿用现状、队列、策略、版本或核数时逐项遵守。冲突或证据不足就说明原因，不能改跑别处。`execution="current"` 原样沿用一致的 Local 或 LBS，仍校验资源、版本和路径，不能带策略或资源覆盖。`local` 不带集群参数。
2. 未指定时用 `execution="auto"`（默认）。结合 Test、Corner、扫参、MC 点数、后仿规模和交互时延判断：在未传显式集群参数（`queue`/`policy`/`spectre`）时，传 `workload="interactive"` 会直接选本机，传 `workload="compute"` 会直接选集群；省略 `workload` 时工具自动按已启用 Test/Corner/预期点数、种子与已有 LBS 策略判断。显式集群参数优先于 `workload`。集群预检失败先报告阻塞原因，不自行降级到本机。
3. LSCS、ICRP 是控制模式。Local、LBS 是分发方式。工具核对全局及各 Test 的 simulation 和 netlisting 生效策略，必要时自动规划临时调整。不要手写 Job Policy、改共享文件、调用 `qsub` 或把同批点交给 `spectre_batch`。

## 3. 调用 `maestro_run`

`maestro_run` 只有 `instance_id`（本次核实的 Virtuoso 实例）和 `session`（对应 Maestro Editing 会话名，非聊天会话 ID）必填。下例标识均须换成实际值。

```json
{"instance_id":"managed_xvfb-1234-56789","session":"fnxSession4","workload":"interactive"}
```

| `maestro_run` 可选参数 | 用法 |
|---|---|
| `execution`、`workload` | 位置取 `auto`、`current`、`local`、`cluster`。`workload` 仅 `execution="auto"` 且无显式集群参数时生效：`interactive` 选本机、`compute` 选集群，省略则自动判断。 |
| `queue`、`policy`、`spectre` | 集群精确分区、已批准的 LBS 策略名、计算节点版本标签。未指定队列可省略或用 `auto`。按现场证据选择，不用登录机默认值代替。 |
| `max_jobs`、`cpu_per_job`、`threads` | 并发作业数、每作业申请核数、每个求解器线程数，各为 1～65536 的整数。线程不超过每作业核数，并发乘以每作业核数受可用额度约束。未知时交给工具核对，勿照抄其他项目配置。 |
| `expected_points`、`expected_seed` | 每个启用 Test 的预期点数为 1～10000000 的整数，预期种子为非负整数。用于核对本次结果，不设置扫描、样本数或种子。这里的点数是整数，独立 Spectre 使用点清单。 |
| `wait`、`wait_timeout_sec` | 默认 `false`，提交后返回。要求等待时传 `true`，等待上限默认 300 秒，可设 0～86400 秒。到期只结束等待。 |
| `confirm_changes` | 初次省略。仅在用户同意本次具体差异后原样回传工具给出的 64 位小写十六进制摘要。 |

例如用户指定 LBS 队列和资源，已核对每个 Test 有三个 PVT 点。即使启用两个 Test 仍传 3，按六个点验收。下列参数只展示调用格式，现场组合须重新核验。

```json
{"instance_id":"managed_xvfb-1234-56789","session":"fnxSession4","execution":"cluster","queue":"rocky8","policy":"novosns","max_jobs":2,"cpu_per_job":1,"threads":1,"expected_points":3}
```

- 托管实例由主控自动处理临时策略。用户桌面 GUI 需要调整时，先向用户展示受影响的 Test、旧值、新值和恢复方式。收到 `confirmation_required` 且 `submitted=false` 时尚未提交。对照 `policies`、`policy_count`、`threads` 和 `target`，若摘要截断则说明范围并补查差异。用户同意后保留原参数，只补 `confirm_changes`。拒绝则停止，配置变化导致摘要失效时重新展示差异。不要自己生成摘要或用布尔值代替。
- 工具通过 Bridge 只提交一次。记录 `run_id` 及已确认的 History。运行中保留原实例和会话，切勿因等待结束就保存或关窗。核对临时配置恢复结果，若值已被人工修改或无法确认归属，保留现状并报告差异。

## 4. 按 `run_id` 跟踪与核验

- 用 `sim_job` 的 `action="list"`、`engine="maestro"` 找回编号，可加 `active_only=true`。按需组合 UTC 日期 `from_date`、`to_date`（`YYYYMMDD`，含两端）、精确状态 `status_filter` 和工作区绝对路径 `workspace`。用原编号查 `status`、`logs`、`result` 或 `wait`，不传 `batch_id`。重启后回原登录机、同一账号和个人目录核对回执。生命周期日志只能证明作业事件，求解证据另查该 History。
- 仅按用户指示对已确认且仍在运行的单次任务调用 `cancel`，核对实例、进程、会话与非空 History，随后复查终态。History 未知、回执丢失或身份冲突时禁止取消或重投。勿猜最后一条 History、用裸调度 ID 删除、停止全会话或重启 Bridge 来恢复。
- 分开报告**执行**和**指标**。分别查看 `execution_outcome` 和 `verification_state`。先核对本次 History 的 Test、每个 PVT 组合、扫参、MC 样本和种子，再逐点检查日志、收敛、有效输出、单位与限值。回调完成不保证求解成功。即使执行成功，未测指标仍记 `unverified`。按全部预期点作分母，列出缺失、失败与未核实项。预览截断时在 `$DSH_HOME/simulation/maestro/YYYYMMDD/<run_id>/` 按 `detail_file` 查完整证据，日期取运行编号前八位。读结果时明确传入本次 [History](maestro-snapshot-and-results.md)。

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

仅在用户另行要求持久化配置且确认了目标和改动后使用。运行和临时策略确认都不授权保存。

| Python | SKILL | 说明 |
|--------|-------|-------------|
| `client.maestro.save_setup(lib, cell, *, session="")` | `maeSaveSetup` | 将 maestro 设置保存到磁盘 |

```python
client.maestro.save_setup("myLib", "myCell", session=session)
```
