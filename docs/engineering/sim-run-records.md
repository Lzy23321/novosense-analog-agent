# 仿真运行记录与热盘目录

> 已落地规范，仿真相关开发必读。未来 M8 知识蒸馏与 RAG 规划见 [知识库设计](knowledge-design.md)。

独立 Spectre 用 `spectre_run` 跑一份网表，用 `spectre_batch` 跑清单，按 `run_id` 或 `batch_id` 交给 `sim_job` 管理。`execution` 选择本机或集群，`mode` 决定文件位置，两者独立。提交或求解完成均不能证明电气指标达标。Maestro 对已打开的 Editing 会话用 `maestro_run`，按原 `run_id` 用 `sim_job` 查询。6.1～6.3 的网表、热盘和 `run.json` 约定用于独立 Spectre。Maestro 的设计、结果目录和 History 由 ADE 管理，见 6.5。

---

## 6. 配套规范：模拟仿真目录组织、热盘管理与 Git 平滑演进

### 6.1 双模式分流（兼顾日常轻量试探与正式严格留痕）
- **摸底草稿模式（`scratch`）**：一次性器件特性扫描、小电路试探、临时排错，网表快照、日志、波形和 `run.json` 均在 `<SIM_SCRATCH>/scratch/<run_id>/`，不向工作区写入草稿。需长期保存时按 6.3 归档。
- **正式实验模式（`experiment`）**：模块设计迭代、多 Corner/PVT 回归、评审与 M4 报告输入，严格执行下方三目录物理分离。

### 6.2 三目录物理分离（第一天划清未来 Git 白名单）
```text
1) 工作区源码区（纯文本、无大文件 —— 未来引入 Git 时直接纳入的白名单区）：
<workspace>/ai_sim/experiments/<模块或任务名>/
├── spec.yaml       # 可选极简规格（模块、@clv、目标指标、比较符与单位，参考 CACE）
├── netlist/        # 网表与参数化模板（dut/ tb/ runs/ va/）
└── scripts/        # 仿真驱动与指标提取脚本

2) 工作区运行记录区（不进 Git；一运行一独立目录，消灭单文件并发冲突）：
<workspace>/ai_sim/runs/<run_id>/
├── run.json        # 原子写入的完整运行单（见 6.3）
└── summary.md / *.png  # 轻量结论与关键图

3) 热仿真重数据区（大容量仿真盘，默认可按两阶段策略回收，绝不混入手动 ADE 目录）：
<SIM_SCRATCH>/<项目键>/<run_id>/
├── input.scs       # 当次实际送入仿真器的网表快照
├── spectre.raw/    # 原始 PSF 波形
└── spectre.out     # 完整仿真日志
```

- **集群目录选择** 只使用目标分区、版本与指纹有效的兼容记录所覆盖的共享热盘。自定义目录同样需要验证，不能沿用本机临时盘兜底。集群运行目录另有 `cluster-run.sh` 和调度日志 `qsub.log`。参见[集群仿真环境与接入设计](cluster-simulation.md)。
- **本机 `<SIM_SCRATCH>` 三级路由**：优先 `$NOVOSENSE_SIM_SCRATCH` → 其次公司默认 `/simulation/<USER>/ai_sim` → 无 `/simulation` 时兜底 `0700` 权限的 `/var/tmp/novalab-<USER>/sim`（避开 `bwrap --tmpfs /tmp` 跨命令清空陷阱，并在 `run.json` 中同时记下主机名与路径）。
- **`<项目键>`**：规范化项目根路径的 SHA-256 前 16 位（避免不同产品线同名项目撞车并控制路径总长）。
- **`run_id` 命名**：UTC 秒级时间戳 + 16 位随机 hex（如 `20261209T081530Z-7f4c91a283bd605e`），通过原子 `mkdir` 占坑。

### 6.3 `run.json` 写入纪律与防误判红线
1. **预期先于结果**：启动 Spectre 前先落盘“进行中”状态的 `run.json`，冻结本次全部预期点清单（每点唯一 `point_id`、实际参数/种子、采用的指标与限值判据），杜绝“60 点只成 57 点却误报 100% 通过”。
2. **原子结案**。仿真和输出检查完成后，在同目录写临时文件再原子 `rename` 替换 `run.json`。求解结案后另做指标核验。进程中断或掉电留下的未结案记录不得误删。
3. **逐点核验与重跑**。多点任务即使退出正常且有非空波形，`point_states` 仍为 `unverified`。单点求解 `ok` 也须另验指标。汇总时逐点区分 `ok | non_converged | measure_invalid | spec_fail | not_run`，未核实的保留 `unverified`。已启动仿真重跑必须开新 `run_id`，用 `retry_of` 指回上次记录。
4. **可复现性要求**。[扫描器](../../plugins/novosense-sim/src/spectre-inputs.ts)按 1 MiB 分块读取网表快照和静态引用，同一遍计算 SHA-256。每份网表内按真实路径去重，遇到已访问的路径停止向下展开，不跨 Corner 缓存。遇到未解析项不能宣称完整。作业管理器最多读入 8 MiB 的 `run.json`，准备阶段为结束状态和日志样例预留 128 KiB。此大小仅针对运行记录。正式复核时除主网表 SHA-256 外，还需核对并补齐实际生效的 `include`、PDK 发行号/section、TB 与测量脚本指纹、仿真器完整版本与选项、随机种子及设计库来源（如 SOS 修订或本地修改标记）。
5. **热盘清理与正式留档分离**：不以热盘“打星标”冒充永久归档；热盘回收采用两阶段机制（仅回收已结案、无读者、过宽限期的托管目录，绝不触碰工程师手动 ADE 目录）；需评审签核的证据显式复制并校验至 `<workspace>/ai_sim/evidence/<标签>/`（或项目受控证据区），并清晰标示三档可复核级别：**可查数值 / 可从波形重算 / 可重新仿真**。

### 6.4 私有作业索引与恢复

[独立作业归档](../../plugins/novosense-sim/src/sim-job-archive.ts)与 [Maestro 索引](../../plugins/novosense-sim/src/maestro-store.ts)共用个人 `$DSH_HOME/simulation/`。私有目录 0700，索引文件 0600。只管理 NovaLab 为本人在原登录机和对应热盘创建的任务。NFS 上能看到其他主机的文件不代表可接管。

| 路径 | 用途 |
|---|---|
| `jobs/YYYYMMDD/<run_id>.json` | 每次运行的 UID、登录机、工作区、热盘、执行位置和状态。独立 Spectre 关联运行单摘要，集群网表另记账号、分区、版本、唯一标记和调度 ID。Maestro 关联会话与 History。 |
| `batches/YYYYMMDD/<batch_id>.json` | 独立 Spectre 清单的有序运行编号、每项线程数、并发和总核数上限、停止或阻塞信息。 |
| `active/<登录机>/` | 分引擎保存活动编号指针，供启动时恢复。未核实任务和待恢复设置可能仍在其中。不能根据目录里有没有文件判断求解成败。 |
| `maestro/YYYYMMDD/<run_id>/` | 单次 Bridge 清单、回调、工作文件与临时策略恢复证据。采集到点时，`maestro-points.json` 保存完整逐点明细，返回的 `points` 可能截断。ADE 的实际波形、网表及 History 仍在本次会话指向的目录。 |

`YYYYMMDD` 一律从校验后的对应 ID 前 8 位取 UTC 日期。跨午夜完成、重启和补写都沿用原日期。批次和每一项按各自编号定位。旧平铺 `jobs/<run_id>.json`、`batches/<batch_id>.json` 仍可读，优先使用日期目录。受锁保护的写入方核对归属和结构后可按需迁移旧记录，无须手工搬移。不要删除活动指针来解除阻塞。

今天提交了哪些任务？用 `sim_job(action="list", period="today", view="summary")`。按编号中的创建时间筛选，优先使用显式 `time_zone`（UTC 或 IANA），其次为本轮浏览器时区，缺失回退登录机，多时区冲突需指定。返回自然日、时区来源、`start_utc` 与不含上界的 `end_utc_exclusive`。仅 today 支持时区覆盖，不与 UTC 日期范围混用。

`view="summary"` 先归组再分页。`total` 是顶层行数，`run_count`、`single_count`、`batch_count` 分别是匹配的运行、独立项和批次数。保留 Maestro 单项。跨日或过滤状态时批次只计命中成员，整批用 `status` 查询。索引不完整时留意 `partial`。

`sim_job(action="list")` 不带编号。`from_date`、`to_date` 为 UTC 的 `YYYYMMDD` 闭区间，可只给一端。可组合 `engine`（`spectre` 或 `maestro`）、`status_filter`、`workspace`（精确匹配工作区绝对路径）和 `active_only`。用 `offset`、`limit` 分页，默认 0 和 20，每页最多 100 项。默认列表按单次运行返回，查整批用 `batch_id` 单独查 `status`。示例查指定工作区在两天内创建、仍待核实的 Maestro 任务。

```json
{"action":"list","engine":"maestro","workspace":"/home/example/project","from_date":"20261222","to_date":"20261223","status_filter":"unknown","active_only":true}
```

#### 独立 Spectre 恢复

1. 批次派发前冻结全部网表和预期点，先存各项索引，再写批次索引。索引不复制 `run.json`。派发前核对原运行单的编号、模式、路径及摘要，再按 `input_scan.files` 检查快照。集群还复查引用文件。比较真实路径、文件编号（inode）、大小、修改时间和状态变更时间，变化时停止。旧记录没有这些属性时才重读内容核对摘要。属性检查无法证明内容逐字节相同。集群会额外检查 `input_scan.absent` 中的候选路径，防止排队时新增同名文件改变实际加载的模型。
2. 准备阶段写入的 `run.json` 可显示 `running`，实际可能尚在等待派发或排队。用 `sim_job` 区分 `pending`、`queued`、`running` 和终态。`queue_ms`、`solve_ms` 分别表示可核实的排队与求解耗时。若 `record_state` 为 `inconsistent` 或 `unavailable`，保留索引和原始文件排查。
3. Host 退出会中断本机在跑任务。重启时无法确认的本机进程标为 `interrupted`，不按旧 PID 接管。已提交的集群任务由调度器继续管理，回原登录机按原编号核验身份及记账。已登记批次中的集群待派发项重新预检，存在 `unknown` 时暂停补位，绝不自动重投。
4. 用 `sim_job` 读取批次进度时，`completed` 仅统计求解成功的任务。按页核对所有运行编号和预期点，报告取消、失败、缺失、未验证与实际达标数量。详情见[集群作业管理](cluster-simulation.md)。

### 6.5 Maestro 作业与验收证据

1. `maestro_run` 记录实例、进程启动身份、Editing 会话、设计、启用的 Test、Corner、目标策略、版本与结果目录。提交前持久化意图。对外使用原样的 `run_id`。`bridge_run_id` 是小写的 Bridge 内部编号，`history` 是该会话的 Cadence 历史名。三者不能互换，调度 ID 也不能用来认领某个仿真点。
2. 连接中断后回原登录机，用 `sim_job` 的 `status` 核实清单与回执，`logs` 看生命周期，`result` 读本次结果。`preparing` 中断与已进入 `submitting` 后失联分开处理。启动前 Host 写入一次性凭据，Bridge 进入提交调用前原子领取。重启时能撤回凭据，说明确定没有提交。已领取且回执不明保留 `unknown`，不得重投或取消。先读本地清单，再按原请求句柄对账。实例退出后已确认完成的 History 可离线补查 PSF，缺失指标判定时保留 `unverified`。只有原实例、进程、会话、设计与唯一运行中 History 均确认后才能按用户指示精确取消。`cancelling` 仍需复查。
3. `restore_pending` 表示临时配置仍需处理，核对 `restoration` 的实际结果。结案时仅恢复仍匹配本次写入的值。遇并发修改或身份变化，保留现场，记录未恢复项。暂时无法连接或核实恢复回读时最多尝试三次，失败请人工检查原会话。不要因结束等待或 Host 退出而清理原实例或覆盖用户设置。
4. 新 Host 仅在同实例最后一个任务结案并完成恢复处理后，核实受管目录、持有记录、独占锁、进程身份及空闲状态，再尝试回收脱离原 Host 的 Virtuoso 和 Xvfb。内核不支持 pidfd、归属不清或实例繁忙时告警，保留 `reclaim_pending` 指针并退避重试，最长间隔五分钟。回收标记与仿真结果分开，重启重查不会重投。活跃指针损坏时查询仍可返回部分结果，暂停新 Maestro 提交，核实修复后重新加载。
4. `completed` 表示回调完成。分别读 `execution_outcome`（执行）和 `verification_state`（指标）。缺少 History、点或有效输出时不可推断成功。按全部预期 Test、工艺角、电压、温度、扫描与 MC 样本核对，保留每点求解状态、测量值、单位、限值和失败原因。`expected_points` 是每个启用 Test 的预期点数，`expected_seed` 是预期种子，两者不修改会话。缺失或不匹配须列为验收缺口，禁止缩小分母。审查时另存实际版本、策略、History、日志与必要波形，避免 ADE 历史轮换后只剩索引。

现场复核步骤见[集群仿真环境与接入设计](cluster-simulation.md)。
