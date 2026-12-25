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

## 智能审查与 Virtuoso 防误删

插件在权限下拉菜单中默认提供两档不经过 `bwrap` 的模拟 IC 审查预设，并完整保留 `read-only`、`workspace-write`、`danger-full-access` 及上游可选 `auto-review`：

- **智能审查·流畅（`review-balanced`，新会话默认）**：只读操作、自研安全仿真工具、热盘（`$NOVOSENSE_SIM_SCRATCH`）与 `__ai_draft_*` 草稿直接快通；非草稿 Virtuoso 改写与删除交由独立轻量裁判模型（默认优先 `NOVOSENSE_REVIEW_MODEL`，回退当前会话模型，8 秒超时安全降级）对照用户原话判断——符合明确用户意图静默放行，AI 擅自扩大删除范围优先带理由打回主助手纠偏，存在歧义时再弹确认框。
- **智能审查·严格（`review-strict`）**：常规读写与改写保持宽松，但凡涉及非草稿 Virtuoso CellView、Maestro Test/History、OA 目录或 Cliosoft SOS 破坏性操作的删除/清空覆盖，一律弹人工确认。
- **四条绝对硬红线（审查档位下直接拒绝）**：直接启动 `virtuoso`/`icfb`、删改活跃 `.cdslck`（远端/未知 `.cdslck` 展示 Host/PID/User 弹人工确认）、在 SKILL 中调用 `sh`/`system`/`ipcBeginProcess` 逃逸宿主机命令、删除整个设计库（`ddDeleteObj(lib)`）或写入只读 PDK/共享参考库（`NOVOSENSE_READONLY_PDK_ROOTS`）。
- **多层协同覆盖**：Host 守卫覆盖 `bash` 及 `apply_patch`/`write`/`edit`/`str_replace_editor`，通过 OA/Maestro/SOS 文件指纹与 `clvCatalog` 库信息互补识别（`cds.lib` 部分无法解析时仍能管辖且不阻塞正常操作）；Virtuoso Bridge 离线补丁（`skill_guard.py`）在 SDK/CLI/Daemon 咽喉侧复核实际 SKILL 调用，普通终端脚本与 `danger-full-access` 完全不受影响。边界说明：审查档位不启用 `bwrap`，与工程师共享同一 Linux 账号及 Bridge 进程，Bridge 侧审查上下文通过宿主进程注入的 `DSH_NOVOSENSE_*` 环境变量传递；本地/共享 NFS `.il` 脚本会在加载前做静态检查，但仅存在于 SSH 远端主机的 `.il` 脚本无法在客户端预先扫描。该机制定位是面向正常研发流程的防误操作与防误删护栏，而非内核级或对抗性隔离沙盒。
