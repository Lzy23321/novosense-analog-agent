# novosense-sim

DSH Host 提供独立 Spectre 单次、批次与作业管理，以及本机 `pdk_netlist_gen`。本机用 `NOVOSENSE_EDA_ENV_SCRIPT` 指定环境初始化脚本，集群使用管理员配置的版本入口。

会话可写入当前项目的仿真目录、同一用户各会话共享的 `scratch` 目录和 Virtuoso Bridge 缓存。OCEAN 与 si 在独立的宿主机私有目录中运行。PDK 任务成功后，`netlist.scs` 和 `cdf_report.tsv` 会发布到项目仿真目录。

## Spectre 仿真

| 工具 | 何时使用 |
|---|---|
| `spectre_run` | 一份网表，传 `netlist_path` 或 `netlist_content`。本机默认等待，集群默认返回 `run_id`。 |
| `spectre_batch` | 多份网表，传 `manifest_path`，默认返回 `batch_id`。每项独立建档。默认并发 8、每项 1 核，受 `max_parallel`、`core_budget` 及集群个人上限约束。 |
| `sim_job` | 用 `list` 列出任务，按运行或批次编号执行 `status`、`wait`、`result` 或 `cancel`。`logs` 只接受运行编号。批次取消可用 `pending_only=true` 保留已派发项。 |

默认 `execution="local"`、`mode="scratch"`。`wait` 控制是否等待，`wait_timeout_sec` 默认 300 秒，等待超时不取消。Host 退出中断本机运行，集群已提交的作业保留。回原登录机查询本人原编号，未知状态不自动重投。参见[清单与调用示例](../../skills/corporate/ns-spectre-run/references/cluster-fsched.md)和[索引与恢复](../../docs/engineering/sim-run-records.md)。

本机默认最多并发 8 个任务，可用 `NOVOSENSE_SPECTRE_MAX_CONCURRENCY` 调整。默认不限制总运行时间；将 `NOVOSENSE_SPECTRE_MAX_TIMEOUT_SEC` 设为正数可设置站点时限。求解期间预计长时间没有输出时，传入 `stall_timeout_sec: 0` 可关闭无活动看门狗。

仿真成功必须有非空波形输出。多点任务的 `point_states` 保持为 `unverified`，直到工程师或后处理程序逐点核对波形和测量结果。

大网表使用 `netlist_path`。准备时分块读取快照和静态引用的 `include`、`ahdl_include`，同时计算 SHA-256。相对引用先从引用它的文件所在目录查找。每份网表内按真实路径去重，保留各个 section，循环引用不会导致扫描死循环。不同 Corner 分别检查。`run.json` 记录参数、环境脚本、文件摘要和用于复查的 `input_scan`。诊断计数包含重复日志，另附去重样例和完整日志路径。

## PDK 网表

每次调用 `pdk_netlist_gen` 最多请求 50 个器件。器件或钳位摘要被截断时，从 `netlist_path` 查看完整实例行，从 `report_path` 查看 CDF 参数回读值。

独立 OCEAN 只接收可打印 ASCII（U+0020–U+007E）和 TAB、CR、LF。此限制覆盖写入 SKILL 的器件字段、参数与引脚映射、CDF 模板、作业脚本和 `load` 路径，包括字符串和注释。启动前会检查器件输入和启动模板，加载作业前会复查脚本与命令。中文界面、会话信息、未写入 SKILL 的路径及回读结果不受影响。

遇到 `SKILL_INVALID_CHAR` 时，按提示的字段或脚本、Unicode 码点和行列定位首个非法字符。行列从 1 开始，CRLF 算一次换行。请手动移除 BOM、零宽字符和非法控制符，改用英文注释、半角标点和 ASCII 路径。插件不会自动替换非法字符。

## 离线截图

`capture_screenshot` 可将 Analog Canvas 导出的本地 SVG 渲染为 PNG，也能截取 Virtuoso、ViVA、指定 X11 窗口或整个桌面。默认写入个人仿真热盘的 `screenshots/`，返回文件路径、像素尺寸和字节数。模型支持图片时自动附图；纯文本模型也能保存截图。参数与示例见[功能说明](docs/DETAIL.md)。

## fsched 集群

`ctx.novosenseSim.environment.query` 和只读工具 `sim_environment` 共用快照、实时资源、个人刷新和预检逻辑。独立 Spectre 用 `execution="cluster"` 提交，仅允许本人同名账号，按 `threads` 限制求解器线程，禁止 `extra_args` 和 `eda_profile`。Maestro 仅支持现有会话预检，不纳入作业管理。

管理员在 `site-config.json` 中配置 `sge_bin` 和 `spectre_bins`，后者仅有一个版本时可省略请求中的 `spectre`。共享热盘由兼容记录验证，`shared_roots` 可补充源网表和依赖目录。集群要求输入来源可查、路径可共享。派发前与计算节点启动时复查文件路径、可读性和属性，避免重复读取大文件。运行目录默认 0700，允许 0750 或 0755，拒绝同组或其他人可写的目录。站点旧版限制、身份核对和生产待验证项见[集群环境](../../docs/engineering/cluster-simulation.md)。

## 标准模式与极简防误删护栏

插件在权限下拉菜单中提供默认的 **标准模式（`standard`）**（无 `bwrap` 隔离冲突，完整保留 `read-only`、`workspace-write`、`danger-full-access` 及上游可选 `auto` 自动审查），按「硬拒绝 → 必须人工确认 → 按需触发轻量 AI 裁判 → 直接执行」四级漏斗运行：

- **常规操作零额外开销**：读文件、常规编辑、画原理图、SDK 自动生成 Symbol、跑 Spectre/Maestro 仿真、清理个人热盘子目录直接放行，零额外模型请求和 Token 消耗；不在 Virtuoso Bridge 内部做静态 SKILL 语法树拦截。
- **按需触发轻量 AI 裁判**：仅当 `bash` / `apply_patch` 涉及显式删除、丢弃本地 Git 改动、显式删除 CellView/Maestro、局部 SOS 丢弃或递归 `chmod/chown` 等风险操作时，才唤醒一次轻量裁判模型（默认优先 `NOVOSENSE_REVIEW_MODEL`，回退当前会话模型，8 秒超时安全降级为人工确认）。裁判对照用户最近 1~3 条原话与本会话 AI 新建产物事实判断：符合任务或仅清理本会话中间文件时静默 `allow`，涉及已有资产或存在歧义时返回 `ask` 弹出一键确认框。
- **必须人工确认（跳过裁判）**：删除整个 Virtuoso 设计库、递归清空整个工作区或 OA 库目录、直接删除 `.cdslck`、Git 远端强推（`push --force`）、SOS 强制丢弃/永久清除历史、目标不明的动态 `ddDeleteObj`、以及高危确认弹窗的 `ok/yes/enter` 点击。
- **硬拒绝红线**：文本工具直接改写 Cadence 二进制文件（`*.oa`/`data.dm`/`master.tag`/`maestro.sdb`）、在 Bash 中直接裸启 `virtuoso`/`icfb`/`layoutPlus`、以及清空 `/` 或 `$HOME` 或裸写块设备。
- **权限边界**：标准模式定位为防误操作护栏，使用当前工程师 Linux 账号执行、不启用文件沙盒；共享 PDK、EDA 安装目录、正式设计库及备份恢复由 Linux 文件权限、Cliosoft SOS 权限与存储快照兜底。
