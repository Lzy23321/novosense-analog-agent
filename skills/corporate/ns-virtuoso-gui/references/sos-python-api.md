# SOS 单元视图 API

Virtuoso Bridge 可沿用 CIW 的配置和 GUI 主机连接，操作一个明确指定的 Cliosoft SOS 单元视图。SOS 为可选组件，Bridge 的常规功能不依赖它。如果 SOS 可执行程序或 Cadence 集成不可用，SOS 调用会返回受阻结果，并给出便于处理的诊断信息。

## 配置

> **本机部署必配**：Python 客户端与 CIW 在同一台主机上运行时，必须设置 `VB_SOS_LOCAL_FILESYSTEM=1`。`novalab` 本机模式会自动配置；手动启动客户端时，请先执行 `export VB_SOS_LOCAL_FILESYSTEM=1`。

在 GUI 主机上，按以下顺序查找 SOS 可执行程序：

1. `soscmd=` 参数；
2. `VB_SOS_COMMAND`；
3. 本机 `PATH` 中的 `soscmd`；
4. `$CLIOSOFT_DIR/bin/soscmd`。

显式指定时，可以给出可执行文件的绝对路径，也可以给出命令名或站点封装命令。执行失败后不会自行改用另一套安装。

## Python API

```python
from virtuoso_bridge import VirtuosoClient

client = VirtuosoClient.from_registry(instance_id="<instance_id>")  # 沙盒读不到注册表时用 VirtuosoClient.local(port=port)

status = client.sos.status_cellview("LIB", "CELL", "schematic")
checkout = client.sos.checkout_cellview(
    "LIB", "CELL", "schematic", dry_run=True,
)
cancel = client.sos.cancel_checkout_cellview(
    "LIB", "CELL", "schematic", dry_run=True,
)
checkin = client.sos.checkin_cellview(
    "LIB", "CELL", "schematic", message="Fix gain", dry_run=True,
)
initial = client.sos.register_cellview(
    "LIB", "NEW_CELL", "schematic", message="Initial version", dry_run=True,
)
session = client.sos.diagnose_session_cellview("LIB", "CELL", "schematic")
lock = client.sos.lock_info_cellview("LIB", "CELL", "schematic")
restart = client.sos.restart_session_cellview(
    "LIB", "CELL", "schematic", dry_run=True,
)
```

对于任何可解析的视图，`status_cellview` 都只读。写操作仅支持已保存的 OpenAccess `schematic`、`schematicSymbol` 和 `maskLayout` 视图。Maestro、config、Verilog 及其他类型的视图只允许读取。目标的逻辑名称或解析后的路径中只要含有 `calibre`，就不能签入或登记。

API 在已连接的 CIW 中解析实际的视图目录和主文件，核对 SOS 工作区及精确匹配的状态记录，拒绝处理有未保存更改的缓冲区，并在写入前再次核对目标身份。签出使用 `ddCheckout`。某些 SOS 站点即使客户端已连接到项目服务器，也会拒绝格式化的 `status` 操作。此时，Bridge 会改用 `nobjstatus` 向服务器精确查询目标，不传入读取客户端缓存信息的 `-ucl`。查询结果必须恰好匹配一个对象，各版本字段须一致，修改和锁定标志也须有效。输出格式错误或存在歧义时，写操作会被阻止。
对于签入和首次登记，如果运行时具备所需能力，优先使用已安装的 SOS Design Manager 原生流程。如果原生流程不可用且有 Maestro 会话打开，操作会被阻止，不会改用 `ddCheckin`。原因是某些 IC/SOS 版本的直接 GDM 回调可能改变其他无关 ADE 会话的模式。

取消签出的条件比 SOS GUI 的强制丢弃选项更严格：只接受当前工作区中已保存、没有修改的签出对象，并执行不带 `-F` 的 `soscmd discardco`，不会丢弃修改内容。Bridge 会在发出这条只执行一次的命令前重新解析 CIW 目标并刷新 SOS 状态。要判定成功，还须确认操作后签入的仍是同一版本，且状态干净。

结果包含 `target`、`before`、`after`、`outcome` 和 `diagnostics`。`success`、`noop` 和 `dry_run` 对应 `ok=True`。`blocked` 表示请求在产生任何更改前被拒绝，原因见 `diagnostics`，例如库不受 SOS 管理、存在未保存的修改，或锁属于其他工作区。对于 `status`，它表示未读到 SOS 状态。请求发出后超时或响应丢失时，结果为 `unknown`：Bridge 会重新查询 SOS 状态，但不会重发修改请求，也不会仅凭状态相符就断定是哪次请求执行成功。可使用 `reconcile_cellview(..., receipt=previous_result)` 进行只读复核。

### 会话健康状况与锁归属

`diagnose_session_cellview` 首先执行 `soscmd query is_running`，这不会启动已停止的工作区会话。对于已存在的会话，它会报告服务器连通性、GUI 模式、项目/服务器/RSO 标识、从服务器精确查询到的对象记录，以及原生 `status` 是否仍然可用。据此可以区分健康客户端与状态已失效的客户端；后者仍可查询服务器，但原生状态更新已被拒绝。

`lock_info_cellview` 不带 `-ucl` 向服务器精确查询一个对象，并区分签出属于当前工作区、属于其他工作区、服务器上没有锁，以及对象未签出这几种情况。结果包含 SOS 报告的所有者、签出时间、路径和工作区字段，无需扫描项目或生成历史报告。

对于 `nobjstatus -ga...`，SOS 只返回可用的属性。`Modified` 和 `OutOfDate` 仍是必需的二值标志。较旧的 SOS 包记录若省略 `CiModified`，按假处理；若提供了该字段，则只接受 `0` 或 `1`。对于未锁定的对象，无法获取的锁元数据以空值报告。锁记录格式有误时，CLI 返回结构化的 `blocked` 结果，不会输出异常调用栈。

`restart_session_cellview` 用于恢复已经运行但状态异常的 SOS 会话。健康会话返回 `noop`；已停止或无法识别的会话不会被自动启动。缓冲区有未保存的修改，或已连接的 CIW 中有活动的 Maestro 会话时，恢复会被阻止。首先尝试用常规 `exitsos` 退出。只有已确认正常退出被拒绝，并且设置了 `force_cadence_disconnect=True`，才允许使用强制形式。响应丢失时结果为 `unknown`，不会重试。恢复时通过一次只读的精确对象查询启动 SOS，只有服务器对象验证和原生状态验证都通过，才算成功。

## CLI

```bash
virtuoso-bridge sos status LIB CELL schematic --json
virtuoso-bridge sos co LIB CELL schematic --dry-run --json
virtuoso-bridge sos cancel-co LIB CELL schematic --dry-run --json
virtuoso-bridge sos ci LIB CELL schematic -m "Fix gain" --dry-run --json
virtuoso-bridge sos register LIB NEW_CELL schematic -m "Initial version" --dry-run --json
virtuoso-bridge sos doctor LIB CELL schematic --json
virtuoso-bridge sos session-doctor LIB CELL schematic --json
virtuoso-bridge sos lock-info LIB CELL schematic --json
virtuoso-bridge sos session-restart LIB CELL schematic --dry-run --json
virtuoso-bridge sos session-restart LIB CELL schematic --yes \
  --force-cadence-disconnect --json
virtuoso-bridge sos reconcile LIB CELL schematic --receipt unknown.json --json
```

CLI 退出码 `0` 表示成功、无需操作或试运行，`1` 表示受阻或失败，`3` 表示结果未知。`doctor` 只读，不会占用许可证、保存、签出、签入、执行历史查询或创建差异报告。
`session-restart` 必须传入 `--dry-run` 或 `--yes`。`--yes` 不包含强制断开 Cadence 连接的授权，强制断开须单独指定。请仅在专用且空闲的 CIW 上使用强制断开，因为 `exitsos -F` 会断开 Cadence 与该工作区 SOS 会话的连接。

## 普通 SOS 文件

`client.sos.attach(workarea)` 可对显式指定的普通文件查询状态、对象状态、历史和差异，也可执行签出和签入。写入方法会拒绝 OA 包、`.oa`/`master.tag` 路径、符号链接、目录及 Calibre 相关目标。处理 OA 数据请使用单元视图 API。
