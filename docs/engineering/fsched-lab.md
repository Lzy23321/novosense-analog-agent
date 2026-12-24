# 在 Rocky WSL 上测试模拟集群

[开发脚本](../../scripts/novalab-fsched-lab.py)在当前 Linux 账号下按名称隔离测试环境。它不监听端口，不修改登录配置、生产站点配置或全局 PATH，也不进生产底座。所有命令均在 WSL 仓库根执行。无需 sudo 或系统 Slurm。

## 一次验收

先验证纯调度行为，再根据需要运行真实 Spectre。纯调度测试也随 `./scripts/verify quick` 运行，无需 EDA 许可。

```bash
unset LD_LIBRARY_PATH
source ~/.nvm/nvm.sh
nvm use 24
node --test scripts/tests/fsched-lab.test.mjs
```

[真实电路验收](../../scripts/verify-fsched-lab.mjs)需要本机 Spectre 26.1 和许可。已有最新插件构建时可直接执行最后一行。

```bash
export PATH="$PWD/.runtime/base-dist/runtime/pnpm/bin:$PATH"
pnpm --dir plugins/novosense-sim build
node scripts/verify-fsched-lab.mjs
```

验收期间请独占默认环境。脚本会刷新测试站点配置，替换 lab32 的兼容记录，并按当前账号统计新增作业。丢回执故障也按账号作用于下一笔提交。手工试验请使用另一个命名环境。

脚本在测试站点的 `site-config.json` 中把 `sge_bin` 指向 `<root>/bin`，把 `spectre_bins.SPECTRE261` 指向该目录下权限为 0700 的 `spectre261` 包装器。包装器先加载 `/opt/virtuoso-bridge-lite/cadence-env.sh`，再执行 Spectre。插件工作区为本次新建的 `<work>/rc-<随机后缀>`，热盘根为 `<work>`。

完整验收共运行五次同一份 1 kΩ、2 pF 的 RC 低通交流扫描。脚本加载构建好的仿真 Host，将实际注册的工具交给 DSH 的 `ToolExecutionPipeline`，核验参数、无损 JSON 快照、输出 Schema 和渲染。测试上下文不接入外部策略监听器。每次重启都会在同一 Node 进程内释放插件、注销工具并重新加载，保留测试个人目录和调度器状态。

1. **初始兼容取证**。管理员发现脚本发布拓扑，`sim_environment` 刷新配额。直接调用模拟 `qsub` 向 lab32 提交一个作业，重启 Host 后核对缓存配额、作业 ID、`sacct` 记账、资源限制、版本和 PSF。核验成功才写入 lab32 兼容记录，并确认自动预检只选择已验证的分区。
2. **单作业恢复**。`spectre_run` 以 `execution=cluster`、`mode=scratch`、`queue=auto` 和 `wait=false` 各跑一次正常提交和 `lose-next` 丢回执提交。每次拿到 `run_id` 后重启 Host，用 `sim_job` 等待原作业，最多 75 秒。要求返回 `status=ok`，核对日志、波形和调度 ID，并检查每次只新增一笔作业。
3. **批次恢复与并发限制**。`spectre_batch` 读取工作区的两点清单，以 `mode=experiment`、`max_parallel=1`、`core_budget=1` 提交。拿到 `batch_id` 后重启 Host，再用 `sim_job` 等待，最多 90 秒。要求总数和完成数均为 2，模拟记账恰有两笔独立的单槽作业，第二笔提交时间不早于第一笔完成时间。

每次都从独立的 PSF ASCII 波形插值计算 −3 dB 截止频率，理论值约 79.5775 MHz，容差 0.5%，低频增益偏差须小于 0.01 dB。控制台打印本次工作区路径，详见其中的 `report.json`。单作业、丢回执和批次证据分别保存在 `single`、`lostReceipt` 和 `batch` 中。等待超时后可用下方命令核查原作业，避免重复投递。

本验收覆盖本机模拟调度和真实 Spectre，未覆盖生产 Maestro LBS、许可分发、跨节点 NFS 或实际 fsquota 输出。真实 Virtuoso 本机冒烟另用 `./scripts/verify eda --with-virtuoso`。

## 查看默认环境

首次使用才需要执行 `init`。验收后排查作业时跳过它，以保留脚本配置的 Spectre 路径。

```bash
lab=scripts/novalab-fsched-lab.py
"$lab" init
"$lab" admin discover
"$lab" admin status
"$lab" sinfo
"$lab" fsquota -f json
"$lab" qstat -xml
"$lab" jobs
"$lab" sacct -nP -o JobID,JobName,State,ExitCode,NodeList
```

默认提供 lab32（2 × 32）、lab96（2 × 96）、lab256（1 × 256）三组虚拟节点。个人逻辑核数上限依次为 60、120 和 128。每个环境最多同时执行两个本地作业，按作业绑定一个可用逻辑 CPU，每个进程的虚拟地址空间上限 4 GiB。逻辑槽位、上报内存和 mem_free 不分配实际硬件。仅运行可信本地脚本，模拟账号和资源限制不提供安全隔离。

`init` 输出 root 和 work。重复执行会刷新测试命令入口和测试站点配置，保留已有节点、额度及作业。目录均由系统账号确定。

```text
/tmp/novalab-<系统用户>/fsched-lab/<环境名>/
├── bin/                  仅在测试进程中通过绝对路径调用
├── shared/simulation/    测试站点配置、拓扑、历史和兼容记录
├── dsh/simulation/       插件的测试个人数据
└── scheduler.sqlite      模拟节点、配额、作业和记账

~/.novalab-fsched-lab/<环境名>/
├── rc-<随机后缀>/
│   ├── input.scs、run.sh  初始取证网表和执行脚本
│   ├── spectre.out        初始日志与实际 CPU、内存限制
│   ├── spectre.raw/       初始 PSF ASCII 波形
│   ├── manifest.json      两点批次清单
│   ├── ai_sim/runs/       正式实验运行单
│   └── report.json        作业回执、恢复、测量及预检结果
├── scratch/<run_id>/      两次单作业各自的运行单、日志和波形
└── <项目键>/<run_id>/     批次各点的网表、日志和波形
```

默认环境名为 default。模拟状态可跨插件重启读取，清空 /tmp 后需重新初始化。执行器仅在有工作时启动，不承诺 WSL 关机或执行器被强杀后继续运行。家目录保留已生成的测试证据。

## 单独试验动态变化

```bash
demo=(scripts/novalab-fsched-lab.py --lab demo)
"${demo[@]}" init
"${demo[@]}" resize lab32 4 32
"${demo[@]}" resize newqueue 2 48
"${demo[@]}" quota newqueue 48
"${demo[@]}" --as peer quota newqueue 12
"${demo[@]}" node lab32-n001 down
"${demo[@]}" admin refresh
"${demo[@]}" sinfo
```

`resize` 后两个参数依次是节点数和单节点核数，节点数为 0 时移除空闲分区。缩放前要等该分区作业结束。用 `node NAME up` 恢复接单，已运行作业不随节点下线自动终止。命令 `--as peer` 代表同一 Linux UID 下的另一个虚拟调度账号。可在 `init` 输出的 work 内准备可信脚本后提交。

```bash
# work 指向本次 demo 初始化输出的 work 路径
work="$HOME/.novalab-fsched-lab/demo"
printf 'sleep 1\nexit 42\n' > "$work/fail.sh"
"${demo[@]}" qsub -q lab32 -wd "$work" -N failure -pe smp 1 -l h_rt=00:00:10 fail.sh
"${demo[@]}" jobs
```

支持脚本模式及 `-b y "/bin/bash run.sh"`，日志必须使用新文件。默认超时 60 秒，上限 300 秒。模拟 `-V` 不转发调用环境。用 `qdel <ID>` 取消本人指定作业，`sacct -nP -j <ID>` 核验终态。用 `lose-next` 令本账号下一次成功入队后不返回回执，命令退出 75，按唯一名称查 jobs 或 sacct，避免重复提交。只实现测试覆盖的命令子集，不支持数组、依赖或 MPI。

