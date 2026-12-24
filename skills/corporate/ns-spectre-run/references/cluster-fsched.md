# 独立 Spectre 作业与 fsched 集群

单份网表用 `spectre_run`，多份网表用 `spectre_batch`。本机和集群都用 `sim_job` 追踪原任务。Maestro 交给 `ns-virtuoso-gui`，不要重复投递 ADE 的仿真点。以下版本和路径仅作示例，生产接入仍待现场验证。

## 1. 确定目标和资源

普通轻量本机仿真跳过集群查询。用户只问资源时，调用 `sim_environment` 后停止。需要走集群（用户要求，或未指定执行位置但仿真规模大、耗时长且站点已配集群）时，按需求核对目标分区、版本和每作业核数；可先做只读预检，提交工具也会预检。

```json
{"action":"preflight","engine":"spectre","queue":"auto","spectre":"SPECTRE261","threads":2}
```

仅 `ready` 且本人实时配额已核实才可投递。查看 `selected_queue` 和各分区 `reasons`。遇到 `blocked` 或 `unverified`，报告限制或缺失证据，保留用户指定的分区、版本和执行位置。空闲核数可能随时变化，允许提交时仍可能排队。

| `spectre_run` 和 `spectre_batch` 共用参数 | 用法 |
|---|---|
| `execution` | 轻量单点默认 `local`；大网表/多点/大批量且站点已配集群时可选 `cluster`（用户指定时按用户执行）。 |
| `mode`、`experiment_name` | 默认 `scratch`，正式留痕用 `experiment`。可附实验名。 |
| `solver_mode`、`output_format` | 求解器默认 `spectre`，也可选 `aps`、`ax`、`cx`、`mx`。默认 `psfascii` 适合内置波形解析器。 |
| `eda_profile` | 仅本机可选。名称见工具说明，未指定时省略。 |
| `queue`、`account`、`spectre` | 本机不传这三项。集群用分区原名或 `auto`；账号限本人 Linux 同名账号；`spectre` 填站点配置的精确版本标签（站点只配置了 1 个版本时可省略，多个版本时必填）。 |
| `threads` | 单作业核数。批次和集群默认 1，显式限制求解器线程数。多核时集群申请相同数量的单节点槽位。 |
| `timeout_sec`、`stall_timeout_sec` | 总时限默认 0，仍受站点上限约束。集群正时限交由调度器执行。本机日志和波形均无更新默认 600 秒后终止，可用 0 关闭停滞检测。 |
| `wait`、`wait_timeout_sec` | 仅本机单次默认等待。可显式开启或关闭等待，默认等 300 秒。`wait_timed_out=true` 仅表示本次等待超时，用原编号跟踪。 |

`resources` 一次返回站点配置的 Spectre 版本和各分区已验证的独立版本。仅站点配置了单个版本时可自动选版，多个版本须显式指定 `spectre`；自动选队列（`queue="auto"`）不会擅自改版本。查对应版本手册可用 `eda_api(product="spectre",action="search",query="AC Analysis",version="SPECTRE261")`。

## 2. 单份网表或批次清单

集群计算节点看不到登录机本地盘（如 `/tmp`），因此传给集群的 `netlist_path` 及其 `include` 引用的文件都必须放在计算节点可读的共享存储目录内（如已获共享验证的工作区或个人热盘，具体允许的共享根目录以站点配置或批次/提交拦截报错返回为准；下例假设工作区已位于共享目录中）。提交后工具会自动校验这些依赖文件在排队期间未被改动，并自动把网表所在目录作为 `-I` 搜索路径传给 Spectre 以解析相对 `include`（无需手动传 `-I`）。若只是无本地相对引用的小规模自包含网表，也可直接传 `netlist_content`，不依赖源目录位置。批次输入受阻时，`blocked` 返回受影响项（从 1 开始）、允许的共享根目录和派发数，整批尚未登记，无需取消。

`spectre_run` 的 `netlist_path` 和 `netlist_content` 必须二选一：中大型电路或含相对 `include` 的网表优先写成 `.scs` 文件传 `netlist_path`（指向当前工作区或个人热盘内的已有网表，软链接实际目标同样受此限制）；仅几十行以内的简单自包含小电路直接传 `netlist_content`。正式多点/多 Corner 实验可用 `expected_points` 在跑前登记预期点清单以核对完整性（不会修改网表，单点可省略），确认需要重跑时用 `retry_of` 指向旧 `run_id`。`extra_args` 仅本机排查收敛或需特殊 CLI 选项时使用，禁止覆盖输出路径或线程数；集群改用 `spectre` 参数选版本且命令行/槽位严格受管，禁止传 `eda_profile` 和 `extra_args`。

```json
{"execution":"cluster","queue":"auto","spectre":"SPECTRE261","threads":2,"netlist_path":"decks/tt.scs","wait":false}
```

`spectre_batch` 必填 `manifest_path`，传入 JSON 清单文件路径。`max_parallel` 默认 8，`core_budget` 限制该批次的总核数，默认等于 `max_parallel × threads`，至少容纳一个任务。两者及 `threads` 均为 1～65536 的整数。单批在途数量不超过 `min(max_parallel, floor(core_budget / threads))`，集群还受个人核数上限和已占资源约束。下例每份 2 核，预算 4 核，最多同时派发 2 份。

```json
{"execution":"cluster","mode":"experiment","manifest_path":"plans/corners.json","queue":"auto","spectre":"SPECTRE261","threads":2,"max_parallel":4,"core_budget":4}
```

清单最大 4 MiB，`jobs` 含 1～1000 项。清单和各网表文件限当前工作区或个人仿真热盘。所有相对路径都从工作区根解析。例如下列 `decks/tt.scs` 位于工作区的 `decks` 下，与 `plans` 同级。

```json
{
  "jobs": [
    {"netlist_path":"decks/tt.scs","expected_points":[{"point_id":"tt_25","params":{"temp":25}}]},
    {"netlist_path":"decks/ss.scs","expected_points":[{"point_id":"ss_85","params":{"temp":85}}]}
  ]
}
```

每项只写 `netlist_path` 或 `netlist_content` 之一，另可带 `retry_of`、`expected_points`。每份网表最多 4096 个预期点，必填本次运行内唯一的 `point_id`，可选 `params`（数值或字符串组成的参数表）、`seed`（整数）和 `spec_criteria`（验收条件文本）。预期点用于核对完整性，实际参数、扫描和种子仍要写进网表。队列和资源参数写在工具请求中。

## 3. 按原编号等待、取结果或取消

| `sim_job` 的 `action` | 参数与操作 |
|---|---|
| `list` | 不传编号。分页用 `offset`（从 0 开始）和 `limit`（默认 20，最多 100）。 |
| `status`、`result` | `run_id` 与 `batch_id` 二选一。查单次状态或批次进度。批次可分页，每页按 `run_id` 取单次详细结果。 |
| `logs` | 仅用 `run_id` 获取 `spectre.out` 和 `qsub.log` 的尾部，各最多 16 KiB。 |
| `wait` | 指定一个 `run_id` 或 `batch_id`，可用 `wait_timeout_sec` 限制本次等待，默认 300 秒。 |
| `cancel` | 先核对目标与数量，按用户指定范围传一个 `run_id` 或 `batch_id`。仅取消批次中尚未派发的任务时加 `pending_only=true`，已提交排队或运行的任务保留。 |

`list` 可组合过滤。`from_date`、`to_date` 为 UTC 的 `YYYYMMDD`（含两端，按编号日期），`engine` 取 `spectre` 或 `maestro`，`workspace` 精确匹配记录中的工作区绝对路径，`status_filter` 按状态筛选，`active_only=true` 只看活动任务。查今天用 `period="today"`，可给 `time_zone`，与 UTC 日期互斥。`view="summary"` 按匹配成员归组后分页。找到编号后另发 `status`，不要给其他操作带列表过滤条件。示例查询某日仍在运行的独立网表。

```json
{"action":"list","from_date":"20261223","to_date":"20261223","engine":"spectre","status_filter":"running","active_only":true,"limit":20}
```

例如等待某批次 60 秒，替换为工具返回的实际编号。

```json
{"action":"wait","batch_id":"20261223T081530Z-7f4c91a283bd605e","wait_timeout_sec":60}
```

- `pending` 表示尚未派发，`queued` 表示已进入调度队列。等待超时后继续查原编号。取消请求发出后复查终态，`cancelling` 仍在处理中。
- `unknown` 可能源于回执丢失、记账延迟或身份冲突。保留原编号和原因，等待核实，不自动重投或按裸调度 ID 删除。批次存在未核实项时暂停补位。
- Host 退出会中断正在执行的本机独立 Spectre 任务。已提交的集群任务仍由调度器管理，未派发项在 Host 离线时不会派发。回原登录机、原个人目录和热盘恢复查询，集群待派发项需重新预检。
- 汇报执行位置、队列与版本、编号、完成数、失败及缺失项。按本次 `raw_dir` [逐点测量 PSF](psf-and-parallel.md)，区分仿真终态 `ok` 与指标通过。未测指标标为 `unverified`，分母保留全部预期点。

## 4. 站点排障

- 队列名须精确匹配，`nova01` 与 `nova1` 不可互换。旧 RHEL 7 节点上曾有 SPECTRE251/261 缺库退出 127 的情况。核对计算节点版本证据，不能仅看登录机安装目录。
- 热盘、网表和依赖应能在计算节点按原路径访问。不要用 `/tmp` 或 `/var/tmp` 交接。源目录避免空格，Spectre 会拆开 `-I` 搜索路径。大网表用 `netlist_path`，批次清单只写路径。每份网表独立分块扫描多层 `include` 和 `ahdl_include`。运行目录默认 0700，0750 和 0755 也可用，同组和其他人不能写入。排队期间不要修改文件或切换软链接。节点复查失败时用 `sim_job(action="logs", run_id=...)` 查看 `scheduler_log` 中的具体路径。调度层报错先看运行目录的 `qsub.log`，求解器报错看 `spectre.out`。
- 旧版 fsched 的 SGE 兼容层曾在 `-terse` 下崩溃，把 `-sync y` 当作脚本名，`-tc` 也不能可靠限流。工具逐项异步提交并控制并发。不要用 Shell 绕开预检、补投或批量删作业。
- 现场 `qacct` 曾把取消记为成功，队列消失也可能只是记账延迟。用 `sim_job` 核对实时队列、作业级记账与退出码，再查本次日志、版本和非空波形。
