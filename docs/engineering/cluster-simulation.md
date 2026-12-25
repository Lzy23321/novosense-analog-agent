# Spectre 与 Maestro 集群环境及接入设计

> 2026-12-23 生产站点调研 + 2026-12-25 `shns186` 现场只读实测补齐（权限、分区规则、真实 `fsquota` JSON、最小环境 `sacct`/`qsub`/`spectre` 与 modulefile）。第 1～3 节记录现场事实，第 4 节说明只读查询与预检，第 5 节说明二期独立 Spectre，第 6 节说明三期 Maestro 与统一作业管理，第 7 节为服务器专项验收计划与待适配项。**新版 NovaLab 在真实生产站点的端到端运行尚未验证。**节点数、队列名、默认版本、策略及配额均为当日观测，不能作为程序常量。

初次调研来自工程师提供的 19 张脱敏截图。补充截图 175～181 用于核实 LSCS 首跑目录的创建时机。按文件名末尾编号，154～162 为静态调查，163～167 为命令矩阵，149～153 为随后受控作业实测。冲突时优先采用同一环境下的实测，并保留适用范围。IC26.1 接口另核对本机 `maeSKILLref`。未在 WSL 重新提交生产作业。

[仿真配置决策树](simulation-decisions.html)提供“用户命令与仿真”和“管理员配置与用户启动”两条主线。选择示例命令或切换条件即可查看后续流程、核对文件和生成只读定位命令。可下载单个 HTML 离线使用，或直接查阅 [WSL 测试提示词](simulation-test-prompts.md)。

## 1. 调度器与作业回执

**站点快照**（155～156、159～160、163～167）。FastOne fsched 10.129，底层为修改版 Slurm 19.05.8-10.129，集群标识 `fastone-1`。SGE 8.1.8 兼容层是 ELF 包装器，仅支持部分 SGE 语义。普通用户的非交互 Bash 不保证继承调度环境。现场 Bash 使用 `source /opt/fsched/wrappers/sge/profile.sge`，csh/tcsh 使用 `madd sge`。原生查询程序位于 `/opt/fsched/slurm/bin/`，可能不在 PATH。站点路径应可配置。

| 环节 | 证据与适用范围 |
|---|---|
| 提交（149、152） | 脚本模式和 `-b y` 均成功。回执形如 `Your job <数字> ("<名称>") has been submitted`。当时 `-terse` 导致包装器退出 134，`-sync y` 被当作脚本名，退出 2。该版本采用异步提交，即使前台等待也由客户端查询。 |
| 资源（149、155、160） | `-pe smp N` 对应单节点 N 槽，未保证 CPU 亲和性。另有跨节点 `mpi`。`-l mem_free=1G,h_rt=00:02:00` 在记账中生效，单独的 `h_vmem=1G` 被忽略。不可把默认 1 MB 占位值当作实际内存保证。 |
| 数组和依赖（149、167） | `-t 1-2` 产生两个子任务，两类任务 ID 环境变量均正确。`-hold_jid` 等待前置作业结束，未证明只在成功时启动。`-tc` 标为 dummy，`-w v` 不验证队列存在。 |
| 活跃状态与资源（155、163～165） | 可用 `qstat -xml`、`squeue`、`scontrol`、`sinfo`、`fsquota -f json`。另有 `fsjobs`、`fsloads`、`fsstat`。现场缺 `qhost/qselect/qalter/qmod/qresub`，`qconf -sql` 可列队列，`qconf -sq` 不支持。 |
| 终态与取消（150、156） | 主查 `sacct` 的作业级状态和退出码，辅以 `fseff`。测试主动退出 42 时 `sacct` 为 `FAILED / 42:0`，`qacct` 报 10880。按 ID 的 `qdel` 成功后 `sacct` 显示 `CANCELLED+`，`qacct` 却报成功。不能依据 `qacct`、队列消失或取消命令返回值结案。 |

截图 152 给出的命令形态如下，尖括号为占位符。多核才附加 PE 参数。路径和环境以实际站点为准。

```text
qsub -b y -V -wd <DIR> -q <QUEUE> [-pe smp N] -N <UNIQUE_NAME> -j y -o <LOG> "/bin/bash <WRAPPER>"
```

`-V` 会导出调用方环境。二期只向 `qsub` 传入最小 PATH、语言、家目录、账号信息和已有的 `CDS_LIC_FILE`、`LM_LICENSE_FILE`，不转发 AI 凭证或记录环境值。工具生成 `cluster-run.sh`，使用管理员配置的绝对路径启动 Spectre。若站点依赖额外环境，由可信包装器初始化。

## 2. 计算节点、版本与存储

下表是抽测节点和调研账号的历史数据（150～153、155、159～161）。队列名原文为 `nova01`，不要把 `nova1` 自动当成同一队列。可见、允许提交、当前有空闲资源是三个独立条件。

| 当日分区 | 当日资源与限制 | 当日计算环境和实测 |
|---|---|---|
| `nova01` | 默认分区，55 节点 × 32 核，样本账号 QoS 上限 60 CPU | RHEL 7.9。Spectre 23.1 的 1 核及 4 核网表通过。 |
| `analog01` | 15 节点 × 96 核，样本账号上限 120 CPU | RHEL 7.9。完成版本和挂载探测，不能由此推断完整 Maestro 回归已通过。 |
| `rocky8` | 1 节点 × 256 核，受提交主机 AllocNodes 限制，未见同类 QoS 硬上限 | Rocky Linux 8.9。Spectre 25.1 的 1 核及 4 核网表通过。托管 IC25.1 的 Maestro 多点实测通过。 |

- RHEL 7.9 抽测可启动 SPECTRE201/211/231、IC618.320/IC231。SPECTRE251/261、IC251/261 直接运行时出现缺库并退出 127，涉及 `libzstd.so.1`、`libmvec.so.1`、`libcdsQt5Core.so.5`。Rocky 8.9 样本可运行上述五个 Spectre 版本。安装目录存在或二进制可启动只证明该层能力。
- 现场报告在 RHEL 7 和 Rocky 8 环境分别观察到 Spectre 201 和 251 默认值。登录机版本、Virtuoso 实例版本、计算节点 Spectre 版本分别记录。独立网表不强制绑定 Virtuoso 版本。
- 三个分区的抽测节点共享 NFSv3 的 `/simulation`、`/home`、`/home/libman`、`/apps`，`/nashome/<USER>` 指向 `/home/<USER>`。UID/GID 一致，`/simulation/<USER>/ai_sim` 的回写秒级可见。按[仿真运行记录](sim-run-records.md)分离草稿、实验和证据。仅本机可用的 `/tmp`、`/var/tmp` 不作为跨节点交接目录。自定义热盘、项目路径、软链接目标和 PDK 依赖要单独验证。
- 站点每日清理脚本会处理 `/simulation/<USER>` 下深度 5～13、修改时间超过 30 天的部分 `.tmpADEDir_<USER>`、`psf`、`xcelium.d`。需要长期复核的结果另行归档。现场还观察到 NFS 文件占用导致临时目录延迟清理。

## 3. Maestro 现场配置与已知限制

- **控制模式与分发策略**（151～153、156～162）。12 个抽样设置的控制模式均为 LSCS。站点通过 `.cdsinit` 注册策略 `novosns`，来源为 `/home/project/cad_data/config/novosns_job_policy`。当时的属性为 `distributionmethod=LBS`、`jobqueue=nova01`、`maxjobs=8`、`defaultcpuvalue=1`、`defaultmemoryvalue=1000`、`runtimeout=-1`，环境中有 `LBS_BASE_SYSTEM=LBS_SGE`。部分设计实际引用 `Maestro Default`、工作区 `.jp` 或旧的 Command/srun 配置。策略注册不代表每个 Test 都已选用。
- **成功组合**（151、153）。托管 IC25.1 中使用 LSCS，基于 `novosns` 的策略配置 LBS、`rocky8`、`maxjobs=2`。Nominal、C_25、C_85 共三点均完成，日志无错误，History 数据库写入节点名和 `statusCode=20 / simulation finished`。这证明了此组合的分发，未验证所有指标或其他 IC 版本。
- **进度及退出**。现场结果示例为 `/simulation/<USER>/<LIB>/<CELL>/maestro/results/maestro/<history>.rdb`，SQLite 中观察到 `point`、`testStatus`、`error`、`host`、`simResourceInfo`。主 Virtuoso 退出后曾有两个执行作业仍存活，实测人员随后手动清理。不能承诺 GUI 退出后剩余点都会启动、回调必达或结果完整。
- **需向 CAD 复核**。现场有版本相关队列排除规则和字符串版本判断疑点，IC25.1 启动日志还出现过 `continueICRPRunOnAbruptGUIExit` 未绑定。应读取当前会话的实际设置，不照抄初始化脚本的推断。安装包有 `maeBroker`，未见集中 Broker 配置；`ADE_Sim_Manager` 查询同时出现不支持的许可告警。95267、独立 Simulation Manager 和外部 Broker 的可用性仍未确认，不作为已通过 LBS 路径的先决条件。

### 3.1 2026-12-25 `shns186` 生产现场只读实测补齐

在 `shns186`（Rocky Linux 8.9，`hostname` 返回短名 `shns186`）以普通无 `sudo` 账号完成 6 组只读实测（未提交作业、未启动 Virtuoso），补齐以下关键工程事实：

1. **目录属主、权限与软链布局**：
   - 调度与配额程序全为 `root:root` 普通目录/ELF 64-bit 真文件（零软链，`drwxr-xr-x` / `-rwxr-xr-x`）：
     - `/opt/fsched-10.129/slurm-2.6.32-2.12/bin/{scontrol,sinfo,sacct,squeue}`
     - `/opt/fsched-10.129/wrappers-2.6.32-2.12/sge/bin/{qsub,qdel}`
     - `/opt/fsched-10.129/wrappers-2.6.32-2.12/fsutils/bin/fsquota`
   - 共享盘 `/simulation`、`/home` 为 `root:root`（`0755`），个人目录 `/simulation/<USER>`、`/home/<USER>` 为 `<USER>:analog`（`0755`）；
   - 软件根 `/apps` 属主为 **`cad01:cad`（`0755`）**，`/apps/Cadence` 为 **`root:root`（`0775`，`drwxrwxr-x`）**；Cadence 目录含官方软链 `SPECTRE231/tools -> tools.lnx86` 及 `tools.lnx86/bin/spectre -> ../spectre/bin/spectre`（经 `share/bin/cdnWrapper` 依 `argv[0]` 分发，不可直接调用 `cdnWrapper`）。
2. **最小环境变量实测（`env -i PATH=/usr/bin:/bin LC_ALL=C USER=$USER HOME=$HOME`）**：
   - `scontrol show config`（`ClusterName = fastone-1`）、`scontrol show partition -o`、`sinfo -h -N -o '%P|%N|%c|%m|%f|%t|%C'`、`squeue -h --local -u "$USER" -o '%i|%j|%u|%U|%P|%V|%T|%S'`、`fsquota -f json`、`qsub -help`、`/apps/Cadence/SPECTRE231/tools/bin/spectre -V` 均直接返回退出码 `0`，无需额外注入 `SGE_ROOT` / `SGE_CELL` / `MMSIM`；
   - `sacct -nP -X -D --local -u "$USER" -S YYYY-MM-DDTHH:MM:SS -o 'JobID,JobName,User,UID,Partition,Submit,State,Start,End,ExitCode,Cluster'` 返回精确 11 列（含 `COMPLETED`、`CANCELLED by <UID>`、`0:0`、`fastone-1`），与 [cluster-accounting.ts](../../plugins/novosense-sim/src/cluster-accounting.ts) 契约一致；该版本 Slurm 不接受 `-S now-30days` 等相对时间，必须传绝对时间 `YYYY-MM-DDTHH:MM:SS`。
3. **`scontrol show partition -o` 完整访问控制规则（与 `sinfo` 节点数一致）**：
   - `nova01`（默认，55 节点，1760 CPU）：`AllowGroups=analog,layout,digital,cad,vip`、`AllowAccounts=ALL`、`AllowQos=ALL`、`AllocNodes=ALL`、`QOS=N/A`、`State=UP`；
   - `analog01`（15 节点，1440 CPU）：`AllowGroups=analog,cad`、`AllowAccounts=ALL`、`AllowQos=ALL`、`AllocNodes=ALL`、`QOS=N/A`、`State=UP`；
   - `rocky8`（1 节点，256 CPU）：`AllowGroups=ALL`、`AllowAccounts=ALL`、`AllowQos=ALL`、`AllocNodes=shns186,rockey8-9v2`、`QOS=N/A`、`State=UP`。
4. **真实 `fsquota -f json` 原始结构**：
   - 顶层为 `{"qos_associations": [...], "unlimited": false, "user": "<USER>"}`（无顶层 `cluster_id`、`uid`、`partitions`）；
   - **同一分区存在多条关联**：例如 `analog01` 同时返回 `account="_fsched_all"`（`qos="fastone-1-_fsched_all-analog01"`, `cpu.limit=null`, `source="(no limit)"`）与 `account="analog"`（`qos="core120"`, `cpu.limit=120`, `cpu.available=120`, `source="QoS(PU)"`）；`nova01` 为 `account="analog"`、`cpu.limit=60`；`rocky8` 仅有 `_fsched_all` 条目，**`cpu.limit=null`（无硬上限）**；
   - 每条关联的 `resources` 含 `accrue_jobs / cpu / gpu / memory_gb / memory_mb / nodes / running_jobs / submit_jobs`，每项结构为 `{"available": int|null, "limit": int|null, "source": string, "used": int}`。
5. **IC 安装构建号与 modulefile 实测**：
   - `IC_README` / 安装目录实测：`IC618.320` = `IC6.1.8 ISR32`（`IC6.1.8-64b.500.32`）、`IC231` = `IC23.1 ISR17`（`IC23.1-64b.ISR17.40`）、`IC251` = `IC25.1 ISR8`（`IC25.1-64b.ISR8.24`）、`IC261` = `IC26.1 BASE`（`IC26.1-64b.42`，无 ISR 标签）；
   - `/home/.modules/novosns_modules/sge` 设置 `SGE_ROOT=/opt/fsched/wrappers/sge/home`、`SGE_CELL=default`、`LBS_BASE_SYSTEM=LBS_SGE`；
   - `/home/.modules/cadence_modules/spectre/{231,251}` 设置 `MMSIM=/apps/Cadence/SPECTRE{231,251}`、`SPECTRE_FEATURE_FILE=$env(MMSIM)/tools/spectre/etc/files/spectre.dat` 并前置 `tools/bin` 与 `tools/spectre/bin` 到 `PATH`。

## 4. 第一期已实现的只读接口

[仿真 Host](../../plugins/novosense-sim/src/sim-environment.ts) 提供 `sim_environment`。AI 提取约束、解释结果。身份校验、采集、版本判断和推荐均由代码完成。`sim_environment` 不后台轮询、不提交探测或仿真作业、不写入 Job Policy，也不启动实例。普通本机仿真无须调用。操作由 `action` 指定。

| 操作 | 触发查询 | 结果与持久化 |
|---|---|---|
| `list` | 只读公司快照、本人已有缓存，不查调度器或 CIW | 显示分区规模、采集时间和缓存来源。首次使用可创建空的私有目录。 |
| `resources` | 查询实时节点状态、限制及当前用户配额与用量，同范围并发合并，15 秒内复用 | 空闲量和本人用量只留在进程内。本人权限与配额仅在集群身份和配额结构核验通过后保存。 |
| `refresh` | 绕过 15 秒结果缓存，刷新本人视角 | 不更新公司拓扑，无法写入兼容记录。 |
| `preflight` | 重新核对目标分区或全部候选的成员、配额、权限和证据 | 仅本次返回结论。独立 Spectre 不访问 CIW。Maestro 仅检查明确指定的现有实例。 |

`resources` 返回 `configured_spectre_versions`，站点仅配置 1 个集群版本时给出 `default_spectre`（多版本须显式指定 `spectre`）。各分区 `verified_spectre_versions` 仅计未过期且与当前拓扑指纹匹配的独立 Spectre 证据。它不保证个人权限、热盘或线程满足要求。预检和提交共用选版逻辑，多版本不猜，`queue="auto"` 不换版。

`sim_environment` 参数用 `queue` 指定精确分区，默认 `auto`；`account` 指定本人的调度账号。预检默认 `engine="spectre"`，使用目标 `spectre` 版本和单作业核数 `threads`。选 `engine="maestro"` 时另给并行作业数 `jobs`、已有 `instance_id` 和编辑会话 `session`，可额外限定 `ic` 和 `isr`。线程和并行数各默认 1。仅传 IC 和 ISR 可以预估，不能通过会话预检。

```json
{"action":"preflight","engine":"spectre","queue":"auto","spectre":"SPECTRE231","threads":4}
```

- `observed` 仅表示查询，核对 `quota_source`、`stale`、时间戳及各分区 `reasons`。配额来源为 `live`、`cached`、`stale` 或 `unknown`。任何持久缓存都不能用于准入。
- `blocked` 表示明确冲突，例如无权、核数超限、策略队列不符、工作盘在 /tmp 或 /var/tmp。`unverified` 表示资料不足，如旧快照、成员变动、配额未知、策略覆盖不全。缺失分区返回 `queue_not_in_snapshot`。不自动切换显式队列、版本或回退本机。
- 仅在 `ready` 中选择 `selected_queue`，依次考虑个人偏好、排队可能性、空闲核数与名称。当前空闲不足允许排队。不同分区可能共享节点，不能直接累加分区核数。单节点核数和总量只是预估，不保证调度成功。
- 预检验证的是目标版本和管理员证据。返回的 `storage_scope=plugin_scratch_only` 仅覆盖插件热盘，不代表已核对 Maestro 会话的实际结果目录。不会检查每个 PDK 文件、占用许可或验证求解器输出。二期独立 Spectre 的提交与结案另行核验运行路径、依赖、资源参数和日志版本。

### 公司与个人目录

底座升级仅更换程序。共享根取自站点 `site.env` 的绝对 `NOVOSENSE_SHARED_DIR`，启动器据此导出 `NOVOSENSE_SIMULATION_DIR`。旧站点未声明共享根时仅允许从同一站点的绝对 shared-skills 路径推导。普通同事不能通过个人环境替换这条路径。部署管理目录权限并保留数据，灰度阶段不改现网。

```text
<NOVOSENSE_SHARED_DIR>/
├── cadence-index/<安装标签>/{manifest.json,search.sqlite}
└── simulation/
    ├── site-config.json
    ├── cluster-topology.json
    ├── history/cluster-topology-<revision>.json
    ├── eda-compatibility.json
    ├── maestro-capabilities.json
    └── job-policies.json
$DSH_HOME/simulation/
├── jobs/YYYYMMDD/<run_id>.json
├── batches/YYYYMMDD/<batch_id>.json
├── active/<登录机>/
├── maestro/YYYYMMDD/<run_id>/
├── user-preferences.json
└── <身份摘要>/user-resources.json
```

个人目录默认位于 `~/.novalab/dsh` 下。作业与批次按各自 ID 前 8 位的 UTC 日期分目录，旧平铺记录仍可读，见[索引与恢复](sim-run-records.md)。资源缓存的路径摘要覆盖站点目录、集群、登录主机、实际 UID 和调度账号。目录 0700，文件 0600。同目录原子替换，未知结构版本或链接不覆盖。对 `user-resources.json`，权限和限额未变化时，24 小时内不重复写盘。个人缓存满 24 小时、快照版本改变或实时读取失败后仅供历史参考。可选偏好只参与默认值与排序。

```json
{"schema_version":1,"cluster_id":"example","preferred_queue":"queue-a","account":"analog"}
```

```json
{"schema_version":1,"cluster_id":"example","uid":1001,"host":"login01","account":"analog","revision":1,"updated_at":"2026-12-23T08:00:00Z","partitions":[{"name":"queue-a","allowed":true,"cpu_limit":16}]}
```

### 管理员维护

[部署步骤](../ops/server-deploy-guide.md)说明管理员命令。以下均为示意，严禁照抄为生产证据。先配置 `site-config.json`。只接受可信的绝对路径，命令以固定参数运行，不执行配置中的 Shell 文本。

```json
{
  "schema_version": 1,
  "cluster_id": "example",
  "slurm_bin": "/opt/fsched/slurm/bin",
  "fsquota": "/opt/site/bin/fsquota",
  "sge_bin": "/opt/site/sge/bin",
  "spectre_bins": {"SPECTRE261": "/opt/site/bin/spectre261"},
  "shared_roots": ["/home/project", "/apps/pdk"]
}
```

仅做一期查询时可省略后三项。二期投递须配置 `sge_bin`（含 `qsub` 和 `qdel` 的目录）和 `spectre_bins`（精确版本标签到可信包装器或二进制的绝对路径）。包装器须在计算节点可执行，原样传递参数并保留求解器退出码。可选 `shared_roots` 是额外共享绝对路径数组，用于已核验的源网表和依赖目录。运行目录本身仍须落在独立 Spectre 兼容记录覆盖的 `shared_root` 下。

[管理员命令](../../scripts/cluster-admin.py)用 `scontrol show config` 确认集群身份，`sinfo -h -N -o '%P|%N|%c|%m|%f|%t|%C'` 发现拓扑，去掉默认标记，合并重复节点。缩容或改名时交叉核对分区节点总数。成员按名称排序，指纹覆盖节点名、CPU、内存及特征，不含瞬时负载。下例中摘要为占位符，实际文件自动生成。

```json
{"schema_version":1,"cluster_id":"example","source_host":"login01","revision":1,"updated_at":"2026-12-23T08:00:00Z","partitions":[{"name":"queue-a","fingerprint":"<64位小写十六进制>","nodes":[{"name":"node01","cpus":64,"memory_mb":256000,"features":"(null)"}]}]}
```

管理员独立审核下列三份文件，结构均为 `{"schema_version":1,"cluster_id":"example","records":[]}`。以下为各自的一条记录。用实际指纹替换占位符。缺少记录、过期或不明确时保留待验证。镜像、挂载、软件或策略改变后立即撤销受影响的记录，重新验证。成员或硬件变化导致指纹失配，新增节点不会继承旧证据。

**eda-compatibility.json** 记录整个分区及热盘的实测覆盖。独立 Spectre 记录省略 ic 和 isr，Maestro 记录必须同时写这两项。异构分区须全体节点类别通过验证。

```json
{"partition":"queue-a","fingerprint":"<复制真实分区指纹>","shared_root":"/simulation","spectre":"SPECTRE231","ic":"IC251","isr":"ISR2","verified_at":"2026-12-23T08:00:00Z","valid_until":"2027-01-23T08:00:00Z"}
```

**maestro-capabilities.json** 记录按准确版本及控制模式核对过的 API。存在性仅作额外检查。禁止凭函数名猜测参数或语义。

```json
{"ic":"IC251","isr":"ISR2","mode":"LSCS","functions":["maeGetJobControlMode","maeGetJobPolicy","maeRunSimulation"],"verified_at":"2026-12-23T08:00:00Z","valid_until":"2027-01-23T08:00:00Z"}
```

**job-policies.json** 只规定已批准的策略与资源范围。全局和各 Test 的 simulation、netlisting 策略都需可确认。预检核对实际策略名称、队列、分发方式、maxjobs 和 defaultcpuvalue。仿真策略应与请求的并行数和核数一致，所有策略均须落在批准范围内并满足节点和个人限额。集群只选 LBS。Command 和 srun 旧配置缺少对应执行验证，不直接沿用。

```json
{"name":"approved-policy","mode":"LSCS","partition":"queue-a","method":"LBS","max_jobs":2,"cpu_per_job":4,"verified_at":"2026-12-23T08:00:00Z","valid_until":"2027-01-23T08:00:00Z"}
```

### 个人调度器接口和版本证据

[个人查询](../../plugins/novosense-sim/src/cluster-scheduler.ts)还核验 `scontrol show partition -o` 中的分区状态、AllocNodes、账号限制、RootOnly、MaxCPUsPerNode 和节点总数。无法解析的主机表达式、组或 QoS 限制保留待验证。以下为本项目接收的 `fsquota -f json` 约定，可返回单对象或账号对象数组，必须唯一匹配集群、UID 和账号。允许 `allowed`、`cpu_limit` 为 null，`cpu_used` 可省略。仅在已知上限和用量时计算个人余量。

```json
{"cluster_id":"example","uid":1001,"account":"analog","partitions":[{"name":"queue-a","allowed":true,"cpu_limit":16,"cpu_used":6}]}
```

上述单对象/数组格式为当前版本 `cluster-scheduler.ts` 已实现的接口约定。2026-12-25 现场已补齐真实 `fsquota -f json` 的 `qos_associations` 原始结构（见第 3.1 节）；在底座原生适配完成前，若需临时验证须由管理员在独立可执行目录提供只读转换脚本（输出 `account` 须为当前 Linux 用户名，勿放进 `simulation/` 以免部署收权去掉 `+x`）。下一轮底座适配将直接原生解析该格式并支持已核实的无上限分区。

[连接工具](../../plugins/novosense-sim/src/virtuoso-guard.ts)在已有探活中批量读取真实版本和安装路径。Maestro 预检按实例、进程启动身份和租约重新核验编辑会话。运行时查管理员小表，不启动手册检索。排障时使用 [分版本严格检索](../../scripts/build-python-runtime.sh)，普通离线模式仍允许回退。WSL 实测 IC261 的构建号为 `IC26.1-64b.42`，不能当作 ISR42。独立 Spectre 不依赖 IC 的 ISR。三期运行的版本核验见第 6 节。

## 5. 二期独立 Spectre 作业管理

集群批次登记前统一检查源文件、冻结快照及其依赖。原文件还参与指纹和 `-I` 路径解析，工作区可读不等于计算节点已验证共享。内联输入不依赖源目录。公共问题合并报告，单项错误标明序号，整批 `blocked` 时零登记、零派发。提交前及计算节点仍复核。

[作业管理器](../../plugins/novosense-sim/src/sim-jobs.ts)负责本人在当前登录机由 NovaLab 创建的独立 Spectre 任务。`sim_job` 也管理下节的 `maestro_run` 记录。手工提交、裸调度 ID、独立 OCEAN 以及外部 ADE 历史不接管。参数定义见[输入校验](../../plugins/novosense-sim/src/sim-job-input.ts)，调用示例见[技能参考](../../skills/corporate/ns-spectre-run/references/cluster-fsched.md)。

### 提交和限流

- `spectre_run` 接收单份网表，`spectre_batch` 通过 `manifest_path` 读取 JSON 清单。`execution` 默认 `local`，集群显式用 `cluster`。仅本机单次默认 `wait=true`，其余默认异步。等待默认最多 300 秒，`wait_timeout_sec` 到期返回 `wait_timed_out=true`，原任务继续。求解时限另用 `timeout_sec`，集群正时限以 `h_rt` 申请。本机停滞看门狗由 `stall_timeout_sec` 控制。
- 清单形如 `{"jobs":[{"netlist_path":"decks/tt.scs"}]}`，1～1000 项且不超过 4 MiB。每项 `netlist_path`、`netlist_content` 二选一，可附 `retry_of`、`expected_points`。清单和所引网表限工作区或个人热盘，相对路径从工作区根解析。每项准备单独快照、运行单和预期点，全部准备后才开始派发。
- 批次默认 `max_parallel=8`，每项 `threads=1`，`core_budget` 默认两者乘积，至少容纳一项。并发上限取 `max_parallel` 与 `floor(core_budget / threads)` 的较小值，已派发但尚未结案的任务占用名额。集群还核对个人上限、已占用资源和同一目标下的在途任务。空闲不足可能排队，不能将上限当作可立即开跑的数量。逐项异步提交，不依赖旧版数组限流。单次提交也扣除同一目标下的在途额度，已有作业占满额度时返回未提交。批次每轮最多新增 16 项，给状态查询和取消操作留出执行机会。

### 集群准入与投递

1. [提交器](../../plugins/novosense-sim/src/cluster-submit.ts)仅用本人 Linux 同名 `account`，按 `queue` 原名或 `auto` 预检。仅站点配置唯一版本时可省略 `spectre`。要求集群、拓扑修订、账号一致，目标分区 `ready`，实时配额可核实且有个人核数上限。显式指定的分区、版本和执行位置不能自动替换。
2. 集群禁止 `extra_args`、`eda_profile`。单作业按 `threads` 显式传 `+mt=N`，默认 1，多核同时申请 `-pe smp N`。本机不传 `queue`、`account`、`spectre`。批次资源统一指定，不允许各项覆盖。
3. 核验共享热盘、输入和软链接真实路径，拒绝临时盘、未核实依赖、指纹冲突和截断的依赖清单。每份网表独立分块扫描快照和多层 `include`、`ahdl_include`，同时记录 SHA-256。登记集群批次前、派发前和计算节点启动时复查可读性、真实路径、文件编号、大小和时间戳。相对引用依次在引用文件所在目录、运行目录、`-I` 指定的源目录中查找。若排队时在更靠前的目录新增同名文件，不启动求解器。节点检查失败会在 `qsub.log` 报出路径并退出，挂载失败时日志也可能无法生成。运行目录须归本人且本人可读写和进入，默认 0700，允许 0750 或 0755，拒绝同组或其他用户有写权限的目录。还要检查直属父目录，防止他人替换整次作业目录。
4. 派发前持久化提交意图、提交时间和唯一 `job_tag`。每个任务只调用一次 `qsub`，核对标准回执中的名称和数字 ID。回执丢失、输出异常或超时均可能已入队，按原标记查账，禁止自动重投。

### 查询、取消和恢复

- `sim_job` 的 `action=list` 不传编号。`status`、`result`、`wait`、`cancel` 传 `run_id` 或 `batch_id` 之一。`logs` 仅支持 `run_id`，返回求解与调度日志尾部。列表和批次明细用 `offset`、`limit` 分页，默认 0 和 20，每页至多 100 项。取消整批时先停止派发，`pending_only=true` 仅取消尚未派发的项，保留已经排队和运行的项。
- [调度核对](../../plugins/novosense-sim/src/cluster-accounting.ts)用 `scontrol` 确认集群，用 `squeue` 核对活跃作业，用 `sacct` 的作业级记账核实终态和退出码。核对账号、UID、队列、标记、提交时间和已知 ID。以派发前的持久化时间为准，调度器时间允许提前 30 秒或晚 120 秒。身份一致时允许记账仍处于尚无实际开始时间的排队态而实时队列已经启动。只有唯一匹配的活跃作业可按 ID 调用 `qdel`，随后复查终态。查不到、重号、记账延迟或身份冲突时保留 `unknown`，暂停该批补位。
- Host 退出会中断本机在跑任务，已投递的集群作业仍由调度器管理。回原登录机，按[本人私有索引](sim-run-records.md)恢复。未派发的集群批次项须重新预检原集群、账号、队列和版本。核对失败保留阻塞原因。重跑仅在原任务已核实并确需重跑时新建编号，用 `retry_of` 关联。
- 集群求解成功需确认调度终态、零退出码、日志版本匹配、无致命错误或不收敛且本次波形非空。分别记录 `queue_ms` 和 `solve_ms`（可取得时）。批次 `completed` 只统计求解成功的网表。指标保留 `unverified`，从各次 PSF 与测量结果核对全部预期点后再报告达标率。

## 6. 三期 Maestro 提交与统一作业管理

### 6.1 先确定实例与运行范围

[`maestro_run` 参数和 AI 决策示例](../../skills/corporate/ns-virtuoso-gui/references/maestro-run-and-export.md)与[运行计划](../../plugins/novosense-sim/src/maestro-plan.ts)配套。只有 `instance_id` 和 `session` 必填。默认使用独占的托管 Xvfb 实例，用户指定桌面时绑定该 GUI。工具只接收**已打开的具体 Editing 会话**，一次运行其中所有启用的 Test。先核验进程启动身份、窗口、库/单元/视图、控制模式和启用清单。禁用 Test 不应出现在运行结果中。要求的子集与当前清单不符时停止，不能自行切换实例、开启其他 Test 或保存设计。

- 明确指定 `execution`、队列、策略、版本和资源时严格遵守。`current` 原样复用全套一致的 Local 或 LBS 配置，拒绝混用及覆盖参数。`local` 不能指定集群参数。`cluster` 只走 LBS。LSCS 和 ICRP 是作业控制模式，与 Local、LBS 分发方式分开核实。
- 默认 `auto`。未指定位置时 AI 综合交互延迟、仿真复杂度、Test、Corner、扫参和 MC 点数选择 `workload`。短调试可选 `interactive`，计算密集任务可选 `compute`。明确的集群参数优先。无工作量提示时，多个 Test、多个 Corner、预期多点、指定种子或已有 LBS 会倾向集群。预检失败报告具体原因，不能直接降级本机。
- `sim_environment` 的 Maestro 预检只读评估现状。`maestro_run` 按目标检查版本、权限、配额、分区指纹和有效策略。集群要求结果根共享可写，LSCS 还要求 `useLocalPsfDir` 确认为关闭。LSCS 首跑允许正式点目录尚未创建，忽略历史网表目录。ICRP 仍检查网表目录。运行后按本次 History 核对网表、日志、PSF 与节点，证据不足保留未知。
- 现场 IC25.1 ISR8.24、LSCS/LBS、novosns、rocky8 原生新 Test 的正式目录在启动后生成。本机 IC26.1 再次启动前还可能看到上次 History。NovaLab 生产集群首跑待验。

**LSCS 临时目录。** WSL 中实测 IC26.1 的网表服务退出时会删除作业临时路径在 `/tmp` 下的第一级目录。将 `TMPDIR` 设成 `/tmp/novalab-用户名/managed-virtuoso/worker-编号/tmp` 可能连注册表、显示授权和其他运行态一起删除。托管池在站点档位加载后清除 Virtuoso 的 `TMPDIR`，由 Cadence 创建每个作业独立的默认临时目录。Xvfb、Bridge、实例记录和持有凭据仍在个人私有目录。旧实例或用户 GUI 运行 LSCS 前先检查实际 `TMPDIR`，自定义目录会阻断新提交。请使用默认临时环境另开实例，不要改动或清空正在使用的目录。

### 6.2 适配机型与站点版本

[连接探测](../../plugins/novosense-sim/src/virtuoso-guard.ts)从实际 CIW 的 `getVersion(t)` 和 `cdsGetInstPath()` 读取构建串及安装根。档位、登录机默认环境和目录名都不能证明运行版本。实际 IC26.1 的本机 Local 路径可直接使用内置适配，仍须通过接口、会话、资源和路径检查。其他支持范围内的版本须有站点能力证据。IC6.1.8 能启动不代表三期可写、可运行或可精确停止，不能套用新版本调用签名。

对集群（含 IC26.1），管理员按 `maeSKILLref` 和实际 CIW 核实对应 IC、ISR、控制模式下的函数及关键字。`maestro-capabilities.json` 每条记录可选 `version`、`install_root`，填写时必须与实例精确相等。构建串**没有 ISR** 时两者都要填，且必须由管理员根据安装清单或厂商补丁资料核实并填写 `isr`。仅接受唯一有效匹配，已知 ISR 冲突不得覆盖。下面为单条格式示例，`ISR_EXAMPLE` 是占位符，不代表实际补丁。不要将此例直接发布。

```json
{"ic":"IC261","isr":"ISR_EXAMPLE","version":"IC26.1-64b.42","install_root":"/example/IC261","mode":"LSCS","functions":["maeGetJobControlMode","maeGetJobPolicy","maeHasTestJobPolicy","maeGetJobPolicyByName","maeSetJobPolicy","maeRunSimulation","maeStopSimulation"],"verified_at":"2026-12-23T08:00:00Z","valid_until":"2027-01-23T08:00:00Z"}
```

- 运行规划重新获取分区和个人权限、配额，绕过资源浏览缓存。预检只看启用的 Test，仅在明确继承时使用全局 Job Policy。
- 版本与模式通过后，`eda-compatibility.json` 还须覆盖同一 IC、ISR、计算节点 Spectre、分区指纹和实际共享路径，`job-policies.json` 须有对应模式、分区、名称及资源的有效 LBS 批准记录。缺少、过期或匹配不唯一时不猜。`spectre` 约束计算节点兼容记录，现场另从本次日志确认实际版本。
- 先复测第 3 节的托管 IC25.1、LSCS、`novosns`、`rocky8`、`maxjobs=2` 与三点组合。观测到 `rocky8` 能启动 Spectre 25.1 并不证明每个 Maestro Test 实际用了该版本。`nova01`、`analog01` 的 RHEL 7.9 抽样缺库，勿用 IC251/261、SPECTRE251/261 的目录存在作为兼容证据。IC231 和旧 Spectre 组合也须单独验证 Maestro 全链路。

### 6.3 临时策略、提交和恢复

1. 主控读取全局及各启用 Test 的 simulation、netlisting、继承关系、求解器线程与目录。已满足目标时复用。需变更时核实实际策略 DPL，保留继承关系，区分 `max_jobs`、`cpu_per_job` 和 `threads`。不能把策略名或文件路径当作 DPL。核对并发乘以单作业核数、单节点容量和线程上限，当前剩余量不足可能排队。
2. 托管实例自动处理临时设置。需调整用户桌面 GUI 时返回 `confirmation_required`、`submitted=false`、原策略与线程、目标和 `confirm_changes` 摘要。展示差异、影响范围及可能留下的未保存标记。摘要仅在用户同意后连同原参数原样回传。实例、会话快照、目标或工作区变化要重新确认。无差异不要求确认。
3. [策略适配](../../plugins/novosense-sim/templates/maestro_policy.py)在写前比对快照，备份并回读核对设计、Test、Corner、资源和路径。切换命名 LBS 策略按完整站点属性复制，核对队列并保留原始设置。同名策略可能共享并发配置，只有部分作用域已绑定目标名时拒绝不安全的切换。恢复依赖原 CIW 的写后回读。其他会话或禁用 Test 独立绑定了目标命名策略时暂停调整。临时切换后若用户编辑了该策略，保留其修改并报告恢复冲突，不把新字段写入原策略。失败即停止。绝不保存设计、改站点策略文件或自动关窗。结案时只恢复仍与本次写入一致的字段，保留并发修改，核对 `restore_pending` 与 `restoration`。同一会话有待核实任务或涉及临时配置时禁止并发覆盖。
4. [作业主控](../../plugins/novosense-sim/src/maestro-jobs.ts)持久化提交意图，通过 [Bridge](../../plugins/novosense-sim/templates/maestro_bridge.py) 的 `MaestroJobManager` 注册回调并只发送一次 `maeRunSimulation`。由 Maestro 分发仿真点，NovaLab 不再逐点 `qsub`。默认后台，`wait=true` 可有限等待，`wait_timeout_sec` 默认 300 秒，超时不取消。活动及待核实作业保护原托管实例免于空闲回收。
5. `sim_job` 按 `run_id` 继续查询原任务，列表过滤与按日索引见[运行记录](sim-run-records.md)。所选会话的非空 History 必须与原清单一致。显式查询运行态时用 `axlGetRunStatus` 限定该 History 读取完成点数和总数，进度不能代替结束回调或指标核验。未知时只对账，禁止重投或取消。确认唯一运行中的目标后，取消只向原会话传入单元素 `?historyName` 列表。省略 History 可能停止所有运行。LSCS 不使用仅适配 ICRP 的 `maeGetMappingForJobAndPoint` 推断点归属，不能按名称前缀删除调度任务。GUI 退出后仍可能残留作业，无法核实的逐项交 CAD 处理。

### 6.4 分开验收执行与指标

`expected_points` 是**每个启用 Test** 的预期点数。无扫参时按启用的 Corner 计，无 Corner 时按 Nominal 计。两个 Test 各跑三个 PVT 点应传 3，预期总数为 6。有已知预期的扫参或 MC 可显式给出每个 Test 的完整点数，MC 可另给 `expected_seed` 对照实际种子，均不会修改配置。MC 核对 History 的样本数、起始点与种子，例如每个 Corner 采 20 个样本、共 3 个 Corner，则每 Test 预期 60 点。核对每个 Test、Corner 及设计点的唯一性和完整性，不能用重复点抵消缺点。

用 `sim_job(action="result")` 分别查看 `execution_outcome` 与 `verification_state`。回调完成、队列消失、单个 `statusCode=20` 都不足以验收。逐点核对实际工艺、电压、温度、History、求解日志和 PSF，再看 Detail 的测量值、单位、规格和逐点判定。无规格保留 `unverified`，证据无效记 `measure_invalid`，达标与未达标分别为 `verified_pass`、`verified_fail`。IC26.1 的 `near` 保留原值和判定，按规格未通过计。不要把一个汇总 Pass 分摊给多个 Corner。若需只读诊断现场 RDB，核实路径、表结构和 NFS 可见性，使用 SQLite `mode=ro`，不要对写入中的库使用 immutable。

## 7. 服务器专项验收计划（未在真实生产环境执行）

WSL 本地复现见[模拟调度器与真实 Spectre 验收](fsched-lab.md)。模拟队列只在开发环境可用。二期生产上线前仍须以普通账号实测真实配额格式、SGE 回执、Slurm 记账及精确取消、包装器和许可、跨节点共享盘、丢回执恢复及批次限流。

- 变更记录附日期、账号类型、提交主机类别、调度器版本、目标节点类别、IC/ISR、Spectre、策略及脱敏结果。保留旧证据，只给新组合补测。实时数量、负载和配额留在查询结果，不随扩容手改本文。
- 新镜像或挂载变化时，先验证最小跨节点读写及二进制，再测小网表、日志与 PSF。新 IC 或策略组合另验两 Corner、测试级覆盖、退出重连和仅停一个 History。许可与外部 Broker 按实际采用路径核实。
- 本地自动化使用脱敏样例覆盖分区增删、混合节点、权限变化、记账延迟、回执丢失、取消失真和进程标识重用。生产探测须在获得相应授权的测试目录运行。

### 7.0 2026-12-25 现场实测暴露的 4 项底座待适配项（下轮优先改造）

基于第 3.1 节现场输出对照现版代码，确认以下 4 项在正式上线集群仿真前须先在底座代码中一次性适配，使现场部署做到零外挂脚本：

1. **原生 `fsquota -f json`（`qos_associations`）解析与无硬上限分区支持**（`cluster-scheduler.ts`、`sim-environment.ts`、`cluster-submit.ts`、`maestro-plan.ts`）：核对 `user === 当前登录用户名`，按分区聚合多条 `qos_associations`（取最严正整数 `min(limit)` 与保守 `max(used)`）；对调度器明确返回 `limit=null`（`"(no limit)"`，如 `rocky8`）且允许访问的分区，将其安全并发上限封顶于分区 `total_cpu`（而非按 `!cpu_limit` 拦截）。
2. **`AllowGroups` 真实 Linux 属组核验**（`cluster-scheduler.ts`）：`nova01` 与 `analog01` 均设非 `ALL` 的 `AllowGroups`，须通过当前用户真实主组/附加组与 `AllowGroups` 列表比对——命中即放行，合法组均未命中判 `blocked`，避免全员误判 `unverified`。
3. **站点软件路径校验分层放宽**（`cluster-storage.ts`、`scripts/cluster-admin.py`）：`simulation/*.json` 配置文件与用户仿真运行目录继续禁止软链/硬链以防掉包；对 `site-config.json` 中由管理员声明的调度器与 EDA 软件路径（`/opt/fsched/...`、`/apps/Cadence/...`），允许安全软链、CAD 软件账号属主（如 `cad01:cad 0755`）及 `root:root 0775`，守住“软链与真实目标均不可被普通无关用户写入”的防篡改底线，不再需要手工包装脚本。
4. **NFS v3 临时解压目录清理容错**（`scripts/deploy-base.sh`）：生产机实测 `deploy-base.sh --stage` 在版本已成功提交并校验通过后，退出清理 `.deploy-unpack.*/runtime/node/{bin,lib}` 时可能触发 NFS v3 silly-rename（`Directory not empty`）导致误报 `exit 1`；需在版本提交后对清理阶段做短暂重试并降级为告警。

### 7.1 管理员准备与灰度落地

1. 申请两名普通测试账号、专用项目副本和小额测试队列。先记录当前版本、共享配置修订、站点策略与两人各自的任务清单。确认测试账号无需要保留的本机独立仿真，切换底座会重启个人 Host。故障注入、版本冲突和改动验收样本仅限隔离环境，禁止改公共生产配置、其他人的作业或正式设计。
2. 按[部署指南](../ops/server-deploy-guide.md)核验离线归档与校验和。以下为 Bash，先设置归档、发布根和共享根的实际绝对路径。在隔离验收站点先做完整发布验证新版公司技能。现网预装用 `--stage`，不会同步线上共享技能。核对 `candidate` 和 `current` 分别指向候选版与原版。

```bash
env -u LD_LIBRARY_PATH ./deploy-base.sh --archive "$ARCHIVE" \
  --releases-dir "$RELEASES" --shared-dir "$SHARED" --stage --keep 5 --check
readlink -f "$RELEASES/candidate"
readlink -f "$RELEASES/current"
```

3. 对照第 4 节确认共享根、`simulation/site-config.json`、目录属主和读写权限。核实 SGE 初始化、LBS、`scontrol`、`sacct`、`fsquota` 实际输出及软件和许可环境。管理员在选定登录机执行下列命令，核对集群 ID、分区、成员与指纹。发现操作会写共享快照，首次验证用隔离共享根。发现成功不等于批准运行。

```bash
"$RELEASES/candidate/bin/novalab" cluster discover
"$RELEASES/candidate/bin/novalab" cluster status
```

4. 按节点类别做跨机文件回写、所有依赖可读、最小网表、实际 Spectre 日志、PSF、许可和资源核验。CAD 在专用设计手工验证准确的 IC、ISR、队列、LBS 策略和函数签名，再发布第 4 节三份有效证据。核对共享路径覆盖实际网表与结果目录。站点策略注册成功不等于启用 Test 已采用该策略。
5. 两个账号各自从已初始化 Cadence 的环境运行 `"$RELEASES/candidate/bin/novalab" open`，核对底座、插件、Bridge 端口、个人目录和工具列表。验证 `sim_environment` 的 `list`、`resources`、`refresh` 与实际个人配额吻合。分别在已选实例上查 `preflight`，记录返回原因、时间和版本，确认只读操作没有新增 History。用各自账号查不到、也不能取消对方的编号。

### 7.2 小规模实跑与故障复核

每项先记录基线和时间，再操作，最后对照工具、CIW、History、调度记账与实际文件。每项独立记录“通过、失败、未验证”，缺条件的机型不得借用另一机型结论。

| 场景 | 操作 | 验收证据 |
|---|---|---|
| 本机与范围 | 在真实 IC26.1 托管 Xvfb 打开专用 Editing 设计，准备两个启用 Test 和一个禁用 Test。显式 `local` 运行，再用无覆盖 `current` 核实现状。另试只读会话、错误实例和无启用 Test。 | 本机无需站点 ISR 映射。每次有效提交仅一个新 History，只有启用 Test。无效请求无启动记录，设计未保存。 |
| 自动与显式约束 | 在隔离样本分别要求短交互和计算密集任务，查 `target`。再给精确队列、版本、策略或核数，分别模拟错误队列、无权、超额、未共享路径、过期指纹。 | 自动选择与输入相符。显式约束不被替换，集群验证失败无本机运行，解释实际阻塞原因。 |
| 构建与 ISR | 在无 ISR 的实例上分别核实准确的 `version` 和 `install_root` 组合、只给一项、路径不同、重复匹配及证据过期。已报告 ISR 的实例另测冲突记录。 | 只有唯一且在有效期内的准确能力证据可用于该集群实例。构建尾号不会充当 ISR。 |
| LBS 三点 | 在第 3 节组合复核通过的队列上选择 Nominal、C_25、C_85，传 `max_jobs=2` 和 `expected_points=3`。从实际 Test 检查线程、申请核数、网表位置与分发节点。 | 一次 Bridge 启动，Maestro 自行分发。每 Test 三个唯一点。对照节点、版本、日志、PSF 和 History，不要求调度 ID 与点数一一相等。 |
| GUI 确认 | 记录全局和 Test 的两类策略、继承、线程、未保存标志及磁盘设置。选需改动的目标，先拒绝，再修改一个原值后回传旧摘要。最后按新差异获同意并回传新摘要。 | 拒绝或过期摘要均无写入和投递。批准后仅一次提交，配置回读一致，不保存设计。托管实例另验无需桌面确认。 |
| 恢复与并发 | 分别覆盖正常完成、写后回读失败和精确取消。运行中在专用 GUI 人工修改一个临时字段，另试同会话再次请求需改策略的任务。 | 无并发时原设置和继承关系完整恢复。并发修改被保留，其余可恢复值回原值，`restoration` 说明未恢复项。冲突请求不启动，检查 `restore_pending` 并复核磁盘未写入。 |
| 等待与未知回执 | 长任务先设短等待。另在隔离 Bridge 测试端于请求已送达后丢弃启动响应。记录原 `run_id`，查 `status`、`logs`、`result`，分别测试原回执仍可核对和已过期。 | 等待超时原任务继续。回执可恢复时绑定同一 History。无法核实时保持未知，拒绝取消和重投，核对 CIW 没有第二次启动，不能把前置请求返回的 `t` 当 History。 |
| 重启与退出 | 在已受理、未知回执和待恢复设置三个阶段分别重启测试账号的个人 Host，保留原 CIW。回原登录机按原编号核对。另用独立样本关闭专用 GUI，观察剩余调度任务。 | 不重复投递，不按 PID 或端口认领新进程。原会话存活时核对回调与恢复结果，身份变化时停止写入。残留任务逐项登记，不能承诺 GUI 退出后仍完整执行。 |
| 托管实例回收 | 在隔离托管实例提交双点任务，运行中重启个人 Host。保留普通窗口，检查最后一项策略恢复后的进程、活跃指针和注册记录。另测 CIW 忙碌或无法确认空闲。 | 只回收已核实身份且空闲的托管 Virtuoso 和配套 Xvfb。忙碌、身份不明或内核不支持 pidfd 时保留现场和 `reclaim_pending`，按退避重试。核对原作业不再投递，用户 GUI 不受影响。 |
| 双 History 精确取消 | 选无需临时改策略、支持并发的同一 Editing 会话。启动 A，确认 History A 后再启动 B。两者均在运行且绑定不同 History 时，仅对 A 的 `run_id` 发 `cancel`。 | 对照停止调用只含 A，B 继续并单独结案。A 的 `cancelling` 仅表示请求受理，须复查实际停止证据。不能并行时该项记未验证，禁止用全停代替。 |
| PVT 与 MC | 用两个 Test 各三点的设计核对六组实际 PVT。再用已设固定种子的短 MC，传与配置一致的每 Test 总点数和种子。另在样本中测试错种子、少点、重复点、缺波形、无规格和有意越限。 | 错种子、缺点等不可报通过。能区分求解失败、求解成功但越限、缺少规格、测量无效。检查 `progress`、`detail_file` 及原始证据，不能只看截断预览。 |
| 索引与兼容 | 对两个 UTC 日期的独立作业、批次内各项及 Maestro 样本，按[运行记录第 6.4 节](sim-run-records.md)的索引示例组合过滤、分页并核对总数。读升级前旧平铺记录，重启后再次查原编号。 | 两端日期都包含，工作区、状态、引擎及活动过滤准确。跨日任务仍按原 ID 定位，无重复或丢失，旧批次仍可读。 |

### 7.3 发布判定与回退

按组合保存脱敏记录，附候选版本、日期、主机类别、实际 IC/ISR 与 Spectre、策略差异、预期与实测点数、编号、History、执行与指标结果、恢复情况和未验证项。先核实无残留或未对账的测试任务，再按部署指南用 `--promote --sync-builtin-skills auto --keep 5 --check` 转正，核对已发布技能确实包含新入口，普通账号重启后复测最小作业。发现错误停止扩面，撤销失效证据，未转正时保留原 `current`，已转正按指南回滚。程序回滚不会自动还原共享配置、技能或个人索引，保留新旧数据和日志，未结案任务先在匹配版本下对账。
